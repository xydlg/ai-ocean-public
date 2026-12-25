import assert from 'node:assert/strict';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';

const load = (company, name) => import('../' + company + '/src/' + company + '/' + name + '.mjs');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const start = Date.parse('2026-12-10T08:00:00+08:00');

async function openCenter(db, company, now) {
  const module = name => load(company, name);
  const accountIds = ['85001'];
  const scope = new Set(accountIds);
  const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId: 'kb05'}]}));
  const rooms = [];
  const summary = () => ({company, version: '2.0', asOf: now(), accounts, rooms,
    health: {ordersEnabled: company === 'orgbravo', directoryReady: true, directoryAt: now(), directory: {accounts: 1, rooms: 1, awemes: 1}}});
  (await module('center-store')).createCenterStore(db).directory(accounts, now());
  (await module('control-store')).controlStore(db);
  (await module('center-activity-store')).createActivityStore(db);
  const names = {kb05: '本地测试'};
  const roster = (await module('roster')).createRoster({db, now,
    ...(company === 'orgbravo' && {orderNames: names, anchorLabels: names})});
  const archive = (await module('archive')).createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const ad = company === 'orgalpha' && (await module('ad-archive')).createAdArchive(db);
  const team = (await module('team')).createTeam({db, now, collection: scope, label: roster.label});
  const devices = (await module('server-config')).normalizeDevices([{id: 'local', accountIds, tokenHash: hash(company)}], false);
  team.configure(devices, ['local'], null, []);
  const grant = team.byId('local'), secret = randomBytes(32);
  const {accounting} = await module('server-orders');
  const learningKey = (principal, room) => {
    const identity = accounting.learningIdentity({principal, room, orderBinding: roster.orderBinding, at: now()});
    return identity && createHmac('sha256', secret).update(JSON.stringify(identity)).digest('hex');
  };
  const center = (await module('knowledge-center')).createKnowledgeCenter({db, now, team, roster, learningKey});
  const send = request => center.dispatch({request, grant, scope, allowedIds: accountIds, ready: true, summary});
  async function recordCard() {
    const at = now(), endedAt = at - 960_000;
    const room = {company, roomId: '85003', anchorId: '85004', awemeId: 'kb05', accountIds,
      startedAt: endedAt - 3_600_000, endedAt, observedAt: at, status: 'END', partial: false};
    rooms.push(room);
    const card = {sourceRoomId: room.roomId, updatedAt: at, stance: 'within', score: 85, status: 'active',
      support: 3, against: 0, condition: {action: 'observe', stage: 'opening', band: 'within', product: '',
        promotion: false, targetCostFen: 200, targetOrders: 80, edition: 'room'}};
    if (ad) {
      Object.assign(room, {adEligible: true, adSamples: [{accountId: accountIds[0], at, fen: 1000, paid: 5}]});
      room.orderAnalysis = (await module('order-analysis')).resolveOrderAnalysis(room,
        {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, at);
      ad.record(rooms, at);
      const {sharedCardProof} = await module('experience-reader');
      card.proof = hash(sharedCardProof(learningKey(grant.principal, room), {...room, mature: true}, card));
    } else {
      Object.assign(room, {ordersAt: at, sessionSpendFen: 1000, orderCount: 5,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        spendByAccount: [{accountId: accountIds[0], at, fen: 1000}],
        costBasis: {firstAt: endedAt, through: endedAt, spendFen: 1000, orderCount: 5, unmatchedSpendFen: 0}});
      archive.record(summary());
      card.proof = hash([learningKey(grant.principal, room), room.roomId, accountIds, room.startedAt, endedAt, 1000, 5]);
    }
    center.record(summary());
    return card;
  }
  return {send, recordCard};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 同摘要升版后拒绝迟到的旧发布，原版本重试不刷新时间', async () => {
    using db = new DatabaseSync(':memory:');
    let at = start;
    const {send, recordCard} = await openCenter(db, company, () => at);
    const original = [await recordCard()];
    const publish = (version, cards) => send({action: 'publish', version, cards, digest: hash(cards), part: 1, last: true});
    const read = () => db.prepare('SELECT version,at,cards FROM td_knowledge_cards WHERE part=0').get();
    assert.ok(publish(1, original).complete);
    at += 1000;
    assert.ok(publish(3, original).complete);
    const saved = read();
    at += 1000;
    assert.ok(publish(3, original).complete);
    assert.deepEqual(read(), saved);
    assert.throws(() => publish(2, []), {status: 409});
    assert.equal(saved.version, 3);
    assert.deepEqual(JSON.parse(read().cards), original);
    assert.equal(send({action: 'central'}).cards.length, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_knowledge_cards').get().n, 1);
  });

  test(company + ' 学习记录按所有者隔离，重开后同一检查点重传不升版，订正后可恢复', async t => {
    const directory = mkdtempSync(join(import.meta.dirname, 'kb05-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const file = join(directory, 'learning.db');
    using center = new DatabaseSync(join(directory, 'center.db'));
    const {send} = await openCenter(center, company, () => start);
    const {createLearningStore} = await load(company, 'learning-store');
    const {backupKnowledge, restoreKnowledge} = await load(company, 'knowledge-backup');
    const scope = hash('owner');
    const options = {scope, send, signal: new AbortController().signal};
    const roomId = '85002', binding = hash(roomId);
    const checkpoint = (store, asOf) => store.transaction(() =>
      store.checkpoint('confirmed', roomId, {roomId, binding, asOf}, start));
    let first;
    {
      using db = new DatabaseSync(file);
      const store = createLearningStore({db, scope});
      checkpoint(store, start - 1);
      const other = createLearningStore({db, scope: hash('other')});
      other.transaction(() => other.append('confirmed', roomId, {roomId, binding, asOf: start - 2}, start));
      assert.equal(store.list('confirmed', {binding})[0].asOf, start - 1);
      first = await backupKnowledge({...options, db});
      assert.equal(first.rows, 1);
    }
    using db = new DatabaseSync(file);
    const store = createLearningStore({db, scope});
    checkpoint(store, start - 1);
    assert.deepEqual(await backupKnowledge({...options, db}), first);
    checkpoint(store, start);
    const updated = await backupKnowledge({...options, db});
    assert.equal(updated.version, first.version + 1);
    assert.equal(updated.rows, 1);
    using copy = new DatabaseSync(join(directory, 'copy.db'));
    assert.deepEqual(await restoreKnowledge({...options, db: copy}), updated);
    assert.deepEqual(createLearningStore({db: copy, scope}).list('confirmed', {versions: true}), [{roomId, binding, asOf: start}]);
    assert.deepEqual(await backupKnowledge({...options, db: copy}), updated);
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
}

test('同库跨企业及不同所有者写入不改变当前学习记录序号', async () => {
  using db = new DatabaseSync(':memory:');
  const scope = hash('owner');
  const td = (await load('orgbravo', 'learning-store')).createLearningStore({db, scope});
  const dd = (await load('orgalpha', 'learning-store')).createLearningStore({db, scope});
  const other = (await load('orgbravo', 'learning-store')).createLearningStore({db, scope: hash('other')});
  for (const [i, store] of [td, dd, other].entries()) {
    store.transaction(() => store.append('sample', 'same', {value: i}, start));
  }
  assert.deepEqual([td, dd, other].map(s => s.get('sample', 'same').value), [0, 1, 2]);
  assert.deepEqual([td, dd, other].map(s => s.sequence()), [1, 2, 3]);
});

for (const pending of [false, true]) {
  test('较早的' + (pending ? '待核' : '已结算') + '扫描不得覆盖已订正决策或使其提前可读', t => {
    const ledger = episodeLedger(t, {startedAt: start});
    const catalog = createOperatorCatalog(ledger);
    const read = () => ledger.db.prepare('SELECT * FROM knowledge_decision_history').get();
    const first = ledger.read();
    catalog.record([first.room], first.at);
    const original = read();
    const next = ledger.settle(16, 21000, 211);
    catalog.record([next.room], next.at);
    const saved = read();
    assert.notEqual(saved.digest, original.digest);
    catalog.record([pending ? {...first.room, complete: false, pendingReason: 'scope'} : first.room], first.at);
    assert.equal(read().recordedAt, next.at);
    assert.deepEqual(read(), saved);
    assert.deepEqual(ledger.db.prepare('SELECT * FROM knowledge_decision_versions').all(), [original]);
  });
}
