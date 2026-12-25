import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {operatorStudy} from '../orgbravo/tests/orgbravo-learning-operator-history-fixture.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createSessionArchive} from '../orgalpha/src/orgalpha/archive.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';

const start = Date.parse('2026-12-09T08:00:00+08:00');
const stamp = m => start + 60_000 * m;
const load = (company, name) => import('../' + company + '/src/' + company + '/' + name + '.mjs');
const actor = {operator: '甲投手', objectName: '本地测试广告'};
const bid = {...actor, objectType: '项目', objectId: '90', title: '修改项目出价', at: stamp(40),
  changes: ['修改 项目出价: 300 -> 320']};
const reservation = {...actor, objectType: '单元', objectId: '91', title: '修改', at: stamp(40.5),
  changes: ['新增 起量预约: 起量方案1：预算：10000元，生效时间：立即生效']};
const cancelled = {...reservation, at: stamp(75), changes: ['取消 起量预约: 起量方案1']};

async function localCenter(company, db, roster, now, accountIds) {
  const {createKnowledgeCenter} = await load(company, 'knowledge-center');
  const {normalizeDevices} = await load(company, 'server-config');
  const {createTeam} = await load(company, 'team');
  const scope = new Set(accountIds);
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
  const device = {id: 'local', accountIds, tokenHash: 'a'.repeat(64)};
  team.configure(normalizeDevices([device], false), [device.id], null, []);
  const grant = team.byId(device.id);
  const center = createKnowledgeCenter({db, now, team, roster});
  const {admin, read, revision} = center.describe(grant, scope, accountIds);
  assert.ok(admin && read);
  function dispatch(request, full) {
    return center.dispatch({request, allowedIds: accountIds, grant, scope, ready: true, summary: () => full});
  }
  async function request(query, full, signal) {
    signal.throwIfAborted();
    return dispatch(['experiencePatterns', 'operatorLessons'].includes(query.action) ? {...query, replay: 32} : query, full);
  }
  return {...center, dispatch, request, knowledge: {admin, read, revision, local: true}};
}

async function modelInput(center, view) {
  const {company, asOf, rooms: [room]} = view;
  const {buildAnalysis, loadAnalysisReferences, analysisRequestContent} = await load(company, 'client-analysis');
  const {createLearning} = await load(company, 'learning');
  using db = new DatabaseSync(':memory:');
  const learning = createLearning({db, scope: 'b'.repeat(64), now: () => asOf, demo: false});
  learning.observe(view);
  const model = 'local-history';
  const options = {roomId: room.roomId, accountIds: room.accountIds, goal: '', model, history: true};
  const evidence = buildAnalysis(view, options, asOf);
  const ticket = learning.begin({room: evidence.learningRoom(), kind: 'analysis', input: evidence.input, model,
    accountId: null, edition: 'room', paired: true, history: true});
  assert.equal(ticket.canReferenceReviews(), true);
  const signal = new AbortController().signal;
  const joined = await loadAnalysisReferences(center, evidence, ticket, signal);
  const content = analysisRequestContent(joined, ticket, async () => view);
  await content.beforeSend(signal);
  assert.doesNotMatch(content.input, /甲投手|本地测试广告/u);
  return JSON.parse(content.input);
}

async function orgbravo(t) {
  const ledger = episodeLedger(t, {startedAt: start, logs: [[bid], []], unmatchedOrders: 0,
    samples: Array.from({length: 99}, (_, i) => [i + 1, (i + 1) * 150, i + 1 + Math.max(0, i - 40)])});
  const {room} = ledger.read();
  const {view} = operatorStudy({...room, start, learningKey: 'c'.repeat(64)});
  const live = view(1, 5, 1500, 5);
  const center = await localCenter('orgbravo', ledger.db, ledger.roster, () => live.asOf, room.accountIds);
  live.health.knowledge = center.knowledge;
  live.health.directory = {accounts: 2, rooms: 2, awemes: 2};
  return {center, live};
}

async function orgalpha(t, logs, inferred = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '996410123456780001', accountIds = [accountId], awemeId = 'history_dd';
  const base = {company: 'orgalpha', roomId: '996410123456780003', anchorId: '996410123456780004',
    awemeId, accountIds, startedAt: start, status: 'LIVING', endedAt: null, adEligible: true};
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  let at = start;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const store = createActivityStore(db), archive = createAdArchive(db);
  const roster = createRoster({db, now});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const center = await localCenter('orgalpha', db, roster, now, accountIds);
  const detail = {marketing: [{id: '91', projectId: '90', awemeId}]};
  const policy = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80, ordersEnabled: false};
  function state(room, m, observedAt) {
    const item = {...room, observedAt, adSamples: [{accountId, at: observedAt, fen: m * 150, paid: m + Math.max(0, m - 41)}]};
    item.orderAnalysis = resolveOrderAnalysis(item, policy, observedAt);
    return {company: 'orgalpha', version: '2.0', asOf: observedAt, accounts, controlAccountIds: accountIds, rooms: [item],
      health: {directoryReady: true, directoryAt: observedAt, ordersEnabled: false, knowledge: center.knowledge}};
  }
  const prior = {...base, roomId: '996410123456780000', startedAt: stamp(-1440)};
  store.remember(prior, accountId, detail, stamp(-1439));
  store.save({...prior, status: 'END', endedAt: stamp(-1340)}, accountId, [],
    {through: stamp(-1340) - 1, last: stamp(-1335), reconciled: stamp(-1335), status: 'ok'});
  store.remember(base, accountId, inferred ? {} : detail, stamp(1));
  for (let m = 1; m < 100; m++) {
    at = stamp(m);
    center.sample(state(base, m, at));
  }
  at = stamp(116);
  const full = state({...base, status: 'END', endedAt: stamp(100)}, 100, at);
  const [room] = full.rooms;
  store.save(room, accountId, logs, {through: room.endedAt - 1, last: at, reconciled: at, status: 'ok'});
  archive.record(full.rooms, at);
  center.record(full);
  const source = () => createKnowledgeActivity({db}).decisions({...room, mature: true}, new Set(accountIds), at);
  const review = () => center.dispatch({action: 'sessionReviews'}, full).rows[0];
  const opening = () => {
    at = stamp(1445);
    return state({...base, roomId: '996410123456780005', startedAt: stamp(1440)}, 5, at);
  };
  return {db, center, full, source, review, opening};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 已核实营销项目由平台日志进入归纳和模型请求，保留独立票和各自核算口径', async t => {
    const {center, live, opening} = company === 'orgbravo' ? await orgbravo(t) : await orgalpha(t, [bid]);
    const view = live ?? opening();
    const query = {action: 'experiencePatterns', referenceRoomId: view.rooms[0].roomId};
    const page = center.dispatch({...query, replay: 32}, view);
    const cards = page.rows.filter(row => row.edition === 'marketingProject');
    assert.ok(cards.length);
    assert.ok(cards.every(row => row.support === 1 && !row.against && row.days === 1));
    assert.ok(center.dispatch(query, view).rows.every(row => row.edition !== 'marketingProject'));
    const input = await modelInput(center, view);
    const checks = input.经验归纳.filter(row => row.核对事项.includes('出价上调'));
    assert.ok(checks.length);
    for (const row of checks) {
      assert.match(row.核对事项, /^曾有营销项目出价上调记录/u);
      assert.match(row.核对事项, company === 'orgbravo' ? /实单/u : /归因付费/u);
      assert.deepEqual([row.支持数, row.反例数, row.开播天数], [1, 0, 1]);
    }
    assert.doesNotMatch(JSON.stringify(input), /undefined|NaN/u);
  });
}

for (const [label, logs, inferred, reason] of [
  ['窗口外取消', [reservation, cancelled], false, /已取消/u],
  ['仅有历史归属', [reservation], true, /待核/u],
  ['历史归属并有其他操作', [reservation, {...bid, at: stamp(75)}], true, /待核/u],
]) {
  test('企业甲' + label + '时，逐场复盘与开场参考均只记录预约过程', async t => {
    const {db, center, source, review, opening} = await orgalpha(t, logs, inferred);
    const data = source();
    assert.equal(!!data.sequenceMeta.inferredReservations, inferred);
    assert.equal(data.ownerEvidence, inferred && logs.length > 1 ? 'historical' : undefined);
    db.exec('PRAGMA query_only=ON');
    const {operatorSummary, nextCheck} = review();
    assert.match(nextCheck, reason);
    assert.match(nextCheck, /仅记录过程/u);
    assert.match(operatorSummary, /起量预约 1 笔.*10000\.00 元.*仅记录预约/u);
    assert.doesNotMatch(operatorSummary + nextCheck, /第 1 笔前|预约前约|仅作同期观察/u);
    const live = opening();
    const [reference] = center.dispatch({action: 'sessionReviews', referenceRoomId: live.rooms[0].roomId}, live).rows;
    const [first] = (await modelInput(center, live)).开场参考;
    assert.equal(first.操作记录, operatorSummary);
    assert.equal(first.复查重点, reference.nextCheck);
    assert.equal(nextCheck, first.复查重点.replace('起量预约', data.events.length ? '共1笔，笔前累计可核1笔。起量预约' : '起量预约'));
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
}

const plans = db => db.prepare('SELECT * FROM dd_operator_reservations').get();
const journal = db => db.prepare('SELECT * FROM knowledge_decision_history').get();
const comparison = /第 1 笔前|预约前约|仅作同期观察/u;

test('企业甲正常预约重扫仍能观察，只有归属证据改变时同步撤下旧比较，补齐后恢复', async t => {
  const {db, center, full, review, source, opening} = await orgalpha(t, [reservation]);
  const initial = plans(db), observed = journal(db);
  assert.match(review().operatorSummary, /第 1 笔前.*归因付费 10 次.*归因付费 20 次/u);
  assert.match(review().nextCheck, /预约前约10分钟.*归因付费10次.*归因付费20次/u);
  center.record(full);
  assert.deepEqual(plans(db), initial);
  assert.deepEqual(journal(db), observed);
  const id = full.rooms[0].roomId;
  const original = db.prepare('SELECT owners FROM td_activity_session WHERE roomId=?').get(id);
  const setOwners = db.prepare('UPDATE td_activity_session SET owners=? WHERE roomId=?');
  setOwners.run('[]', id);
  assert.equal(source().sequenceMeta.inferredReservations, true);
  center.record(full);
  assert.equal(JSON.parse(journal(db).payload).boosts[0].status, 'uncertain');
  assert.doesNotMatch(plans(db).payload, /before|after/u);
  assert.doesNotMatch(review().operatorSummary + review().nextCheck, comparison);
  assert.deepEqual(db.prepare('SELECT * FROM knowledge_decision_versions').get(), observed);
  setOwners.run(original.owners, id);
  center.record(full);
  assert.deepEqual(plans(db), initial);
  assert.deepEqual(journal(db), observed);
  const [first] = (await modelInput(center, opening())).开场参考;
  assert.match(first.操作记录, /第 1 笔前.*归因付费 10 次.*归因付费 20 次/u);
  assert.match(first.复查重点, /预约前约10分钟.*归因付费10次.*归因付费20次/u);
});

test('企业甲旧缓存即使摘要校验有效，缺少预约核验状态时也不能重放前后比较', async t => {
  for (const logs of [[reservation], [reservation, cancelled]]) {
    const {db, center, review, opening} = await orgalpha(t, logs);
    const {identity, seal, availableAt} = plans(db);
    const payload = JSON.stringify([{at: reservation.at, until: reservation.at + 1000, fen: 1000000,
      before: {from: stamp(30), through: stamp(40), spendFen: 1500, payments: 10},
      after: {from: stamp(41), through: stamp(51), spendFen: 1500, payments: 20}}]);
    const digest = createHash('sha256').update(JSON.stringify([identity, seal, availableAt, payload])).digest('hex');
    db.prepare('UPDATE dd_operator_reservations SET payload=?, digest=?').run(payload, digest);
    db.exec('PRAGMA query_only=ON');
    const {operatorSummary, nextCheck} = review();
    assert.match(operatorSummary, /起量预约 1 笔.*10000\.00 元.*仅记录预约/u);
    assert.match(nextCheck, logs.length > 1 ? /已取消.*仅记录过程/u : /待核.*仅记录过程/u);
    assert.doesNotMatch(operatorSummary + nextCheck, comparison);
    const [first] = (await modelInput(center, opening())).开场参考;
    assert.equal(first.操作记录, operatorSummary);
    assert.equal(first.复查重点, nextCheck);
    assert.equal(plans(db).digest, digest);
  }
});

test('企业甲原先已核实的预约在日志不完整后仅保留过程，原始决策封存不被空页覆盖', async t => {
  const {db, center, full, review, opening} = await orgalpha(t, [reservation]);
  const observed = journal(db);
  assert.match(review().operatorSummary, comparison);
  db.prepare('UPDATE td_activity_session SET partial=1 WHERE roomId=?').run(full.rooms[0].roomId);
  center.record(full);
  assert.deepEqual(journal(db), observed);
  assert.doesNotMatch(plans(db).payload, /before|after/u);
  const {operatorSummary, nextCheck} = review();
  assert.match(operatorSummary, /起量预约 1 笔.*仅记录预约/u);
  assert.match(nextCheck, /待核.*仅记录过程/u);
  assert.doesNotMatch(operatorSummary + nextCheck, comparison);
  const [first] = (await modelInput(center, opening())).开场参考;
  assert.equal(first.操作记录, operatorSummary);
  assert.equal(first.复查重点, nextCheck);
});

test('企业甲同一时刻的干扰补全为取消日志后重算预约，保留其他调控和原归档', async t => {
  const other = {...bid, at: stamp(15)};
  const initial = await orgalpha(t, [other, reservation, {...cancelled, changes: ['审核状态: 通过']}]);
  const current = await orgalpha(t, [other, reservation, cancelled]);
  assert.deepEqual(initial.source().interference, current.source().interference);
  const before = journal(initial.db), after = journal(current.db);
  assert.equal(JSON.parse(before.payload).boosts[0].status, 'observed');
  assert.equal(JSON.parse(after.payload).boosts[0].status, 'cancelled');
  assert.deepEqual(JSON.parse(before.payload).records, JSON.parse(after.payload).records);
  const {db, center, full, review, opening} = current;
  db.prepare('INSERT OR REPLACE INTO knowledge_decision_history VALUES(?,?,?,?,?,?,?,?)').run(...Object.values(before));
  db.prepare('INSERT OR REPLACE INTO dd_operator_reservations VALUES(?,?,?,?,?,?)').run(...Object.values(plans(initial.db)));
  center.record(full);
  assert.deepEqual(journal(db), after);
  assert.deepEqual(db.prepare('SELECT * FROM knowledge_decision_versions').get(), before);
  assert.doesNotMatch(plans(db).payload, /before|after/u);
  const {operatorSummary, nextCheck} = review();
  assert.match(operatorSummary, /调整出价.*起量预约.*仅记录预约/u);
  assert.match(nextCheck, /已取消.*仅记录过程/u);
  assert.doesNotMatch(operatorSummary + nextCheck, comparison);
  const [first] = (await modelInput(center, opening())).开场参考;
  assert.equal(first.操作记录, operatorSummary);
  assert.match(first.复查重点, /已取消.*仅记录过程/u);
  assert.doesNotMatch(first.复查重点, comparison);
});
