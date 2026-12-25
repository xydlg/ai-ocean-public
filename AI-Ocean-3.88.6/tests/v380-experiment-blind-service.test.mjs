import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const scope = '2'.repeat(64), accountId = '1150001', awemeId = '隔离场次';
const minute = 60_000, day = 1_440 * minute, start = Date.UTC(2026, 10, 1);
const goal = {targetCostFen: 700, targetOrders: 10};
const settings = {mode: 'auto', ordersEnabled: false, adScope: 'room', targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders};

function reading(company, index, elapsed) {
  const startedAt = start + index * day, asOf = startedAt + elapsed * minute;
  const endedAt = elapsed >= 15 ? startedAt + 15 * minute : null;
  const through = endedAt ?? asOf, fen = endedAt ? 3000 : 1000, paid = endedAt ? 6 : 2;
  const room = {company, roomId: String(1400000 + index), accountIds: [accountId], awemeId, anchorId: '199001',
    startedAt, endedAt, observedAt: asOf, status: endedAt ? 'END' : 'LIVING'};
  const account = {company, accountId, awemes: [{awemeId}], costAt: asOf, costFen: fen};
  if (company === 'orgbravo') {
    Object.assign(room, {partial: false, learningKey: '9'.repeat(64), sessionSpendFen: fen, orderCount: paid, ordersAt: asOf,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      spendByAccount: [{accountId, at: asOf, fen}],
      costBasis: {firstAt: through, through, spendFen: fen, orderCount: paid, unmatchedSpendFen: 0}});
  } else {
    Object.assign(room, {partial: true, dataIssue: 'binding', adEligible: true, orderCount: null, ordersAt: null,
      costBasis: null, sessionSpendFen: null, learningKey: null, adSamples: [{accountId, at: asOf, paid, fen}]});
    room.orderAnalysis = resolveOrderAnalysis(room, settings, asOf);
  }
  return {company, version: '2.0', asOf, accounts: [account], rooms: [room], controlAccountIds: [accountId],
    health: {directoryReady: true, directoryAt: asOf, ordersEnabled: company === 'orgbravo',
      knowledge: {local: true, admin: true, read: true, revision: '5'.repeat(64)}}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {blindRequests} = await load('learning-experiment');

  test(company + ' 从加密估计记录续算新版盲测，真实场次学习入口独立存储版本，重启不重复计分', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const signal = new AbortController().signal;
    const store = createLearningStore({db, scope});
    let view;
    const open = () => createLearning({db, scope, now: () => view.asOf, demo: false});
    let service = open();
    const request = body => service.request(body, {view, signal});
    for (let n = 1; n <= 5; n++) {
      for (const elapsed of [5, 15, 30]) {
        view = reading(company, n, elapsed);
        service.observe(view);
        if (company === 'orgbravo' && elapsed === 5) assert.equal(service.inheritGoal(view.rooms[0], goal), true);
      }
    }
    const model = 'local-replay';
    for (const roomId of ['1400001', '1400005']) {
      const detail = () => request({action: 'detail', roomId});
      const {session, points: [before]} = await detail();
      const cold = roomId === '1400001';
      assert.deepEqual([before.blindEligible, before.blindCases, before.blindCards, before.blind],
        [true, cold ? 0 : 4, cold ? 0 : 1, null]);
      const point = store.get('point', before.id);
      const {id: pointId, binding, prediction} = point;
      const body = {action: 'experiment', roomToken: session.roomToken, version: 2, roomId, pointId, model};
      await assert.rejects(request({...body, version: 3}), {status: 400});
      await assert.rejects(request({...body, roomToken: ''}), {status: 409});
      const requests = blindRequests({point, cards: store.list('card', {versions: true}),
        samples: store.list('sample', {versions: true}), points: store.list('point')});
      const fingerprint = store.digest('blindV2', binding, pointId, prediction.inputHash, prediction.sourceHash, model, requests);
      store.transaction(() => {
        for (const name of Object.keys(requests)) {
          const {spendFen, orders} = prediction[name === 'realtime' ? 'baseline' : name];
          const reply = {text: JSON.stringify({spendFen, orders})};
          const key = store.digest('arm', fingerprint, name);
          store.append('estimate', key, {roomId, binding, pointId, reply}, view.asOf);
        }
      });
      const overview = await request(body);
      assert.deepEqual(overview.blind, []);
      const [summary] = overview.blindV2;
      assert.deepEqual([summary.count, summary.methods.knowledge.count], cold ? [1, 0] : [2, 1]);
      assert.equal(summary.scores.realtime, 0);
      const [current] = (await detail()).points;
      assert.equal(current.experiment, null);
      assert.equal(current.blind.version, 2);
      assert.equal(current.blind.actual.costFen, 500);
      assert.equal(current.blind.knowledge?.loss ?? null, cold ? null : 0);
      assert.deepEqual(current.prediction, before.prediction);
      service = open();
      assert.deepEqual((await request(body)).blindV2, overview.blindV2);
      assert.equal(store.list('experimentV2', {id: pointId, versions: true}).length, 1);
    }
    assert.equal(store.list('experiment').length, 0);
    assert.equal(store.list('estimate').length, 4);
    assert.equal(store.list('decision').length, 0);
  });
}
