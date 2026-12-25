import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const at = Date.parse('2026-12-22T20:10:00+08:00');
const ids = ['38401','38402'];
for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {managedEvidenceUntil} = await load('operations-leases');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const roomId = '38403', awemeId = 'linked_384';
  const plan = {target: {accountId: ids[0], roomId}, identity: {startedAt: at - 600_000}};
  function sample(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createCenterStore(db);
    store.directory(ids.map(accountId => ({accountId, name: '联检' + accountId})), at);
    for (const account of store.accounts()) {
      updateAccount(store, account, 'awemes', [{awemeId, name: '验收'}], at, '2026-12-22', false);
      store.save(account, flags.awemes);
    }
    const room = {roomId, accountIds: ids, observedAt: at, startedAt: plan.identity.startedAt,
      ordersAt: at, costBasis: {firstAt: at, through: at}, orderAnalysis: {through: at},
      liveByAccount: ids.map(accountId => ({at,accountId})),
      spendByAccount: ids.map(accountId => ({at, accountId, fen: 200}))};
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows,
      stale: false, costFen: 200, costAt: at, detailOmitted: true, detailPartial: false, detailIssues: [],
      detail: null, detailAt: at, metricsAt: at}));
    const view = {health: {directoryAt: at}, asOf: at, rooms: [room], accounts};
    return {room, view, peer: accounts.find(row => row.accountId === ids[1]),
      until: () => managedEvidenceUntil(view, plan, at, at + 120_000, true)};
  }

  for (const kind of ['在播', '设置', '日报']) test(company + ' 整场发送时限包含单主播关联户' + kind, t => {
    const {room, peer, until} = sample(t);
    const set = stamp => {
      if (kind === '在播') room.liveByAccount[1].at = stamp;
      else peer[kind === '设置' ? 'detailAt' : 'costAt'] = stamp;
    };
    set(at - 119_999);
    assert.equal(until(), at + 1);
    set(at - 120_000);
    assert.throws(until, {status: 409});
  });
  test(company + ' 关联户在提交前出现归属疑点或读数倒序时拒绝', t => {
    const {room, peer, until} = sample(t);
    assert.equal(until(), at + 120_000);
    for (const change of [{detailIssues: ['marketingOwner']}, {detailPartial: true}, {stale: true},
      {metricsAt: at - 1}, {detailAt: null}, {metricsAt: at + 1}]) {
      const prior = {...peer};
      Object.assign(peer, change);
      assert.throws(until, {status: 409});
      Object.assign(peer, prior);
    }
    room.liveByAccount.push({...room.liveByAccount[1]});
    assert.throws(until, {status: 409});
  });
  test(company + ' 零耗关联户无日报须有同场零消耗和有效查询凭据，仅作只读', t => {
    const {room, peer, until} = sample(t);
    Object.assign(peer, {costAt: null, costFen: null, stale: true, detailAt: null, metricsAt: null, costQueriedAt: at - 90_000});
    assert.throws(until, {status: 409});
    room.spendByAccount[1].fen = 0;
    assert.equal(until(), at + 30_000);
    peer.costQueriedAt = at - 120_000;
    assert.throws(until, {status: 409});
  });
}
