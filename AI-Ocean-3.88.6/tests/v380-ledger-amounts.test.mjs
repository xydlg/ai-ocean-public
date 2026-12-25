import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {beijingDay, beijingMidnight} from '../orgbravo/src/simple/today-live-rooms-time.mjs';

const day = 86_400_000;
const midnight = beijingMidnight(beijingDay(Date.now())) + 2 * day;
const at = midnight - 3000, startedAt = at - 300_000;
const accountId = '3001', other = '3002', accountIds = [accountId, other], roomId = '501', next = '502';
const device = 'operator', projectId = '8001';
const before = {projectId, enabled: true, parentEnabled: null, related: [], budgetFen: 50_000,
  budgetMode: 'BUDGET_MODE_DAY', bidFen: 1200, bidField: 'cpa_bid'};
const bid = {accountId, roomId, id: projectId, edition: 'standard', bidFen: 1500};
const budget = {accountId, roomId, id: projectId, edition: 'standard', budgetFen: 60_000};
const policy = {actions: ['budgetFen', 'bidFen'], maxBidFen: 1600, maxBudgetFen: 100_000,
  policyVersion: 'f'.repeat(64), settingsVersion: 'b'.repeat(64), managedLimits: {
    bidFen: {maxValueFen: 1600, maxIncreaseBps: 2500, maxIncreaseFen: 300,
      maxAccountIncreaseFen: 400, maxRoomIncreaseFen: 500},
    budgetFen: {maxValueFen: 100_000, maxIncreaseBps: 2500, maxIncreaseFen: 12_500,
      maxAccountIncreaseFen: 20_000, maxRoomIncreaseFen: 25_000}}};
const view = asOf => ({asOf, controlAccountIds: accountIds, rooms: [roomId, next].map(id => ({
  roomId: id, awemeId: 'live_' + id, accountIds, startedAt, status: 'LIVING', endedAt: null}))});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {managedAmounts, ManagedLimitError} = await load('managed-amounts');
  const {approvedReceipt, operationsStore} = await load('operations-receipts');
  const {writeInput} = await load('operations-evidence');
  const {transaction} = await load('../runtime/transaction');

  function setup(t) {
    const dir = mkdtempSync(join(tmpdir(), 'charges-'));
    const path = join(dir, 'center.sqlite'), db = new DatabaseSync(path);
    const ledger = openTenantLedger(tenant, join(dir, 'gateway.sqlite'));
    const store = operationsStore(db);
    const amounts = managedAmounts(db, policy, null);
    const reader = new DatabaseSync(path);
    const again = managedAmounts(reader, policy, null);
    t.after(() => {
      reader.close();
      db.close();
      ledger.close();
      rmSync(dir, {recursive: true, force: true});
    });
    const rooms = time => again.project(view(time), 'another').rooms;
    function reserve(requestId, target, time) {
      const identity = {...target, company: tenant, projectId, startedAt, awemeId: 'live_' + target.roomId};
      const plan = {target, identity, before, layers: ['project'], source: 'managed', leaseId: requestId,
        policyVersion: policy.policyVersion, managedRoomId: target.roomId, managedLimits: policy.managedLimits};
      transaction(db, () => {
        amounts.check(target, before, time);
        store.reserve(requestId, device, store.owner, plan, time, time + 90_000);
      });
      return plan;
    }
    function send(requestId, target, time) {
      const plan = reserve(requestId, target, time);
      assert.ok(store.claim(requestId, store.owner, time));
      assert.ok(store.send(requestId, store.owner, 0, time, time + 9000,
        () => amounts.check(target, before, time, requestId)));
      const permit = approvedReceipt(store.get(requestId), null);
      const {signal, ...command} = writeInput(plan, plan.layers[0], undefined);
      const record = {...permit, command: bindEvidence(command, permit.evidence), now: time + 1};
      assert.ok(ledger.reserve(record, policy).fresh);
      return record;
    }
    return {db, reader, ledger, store, amounts, rooms, reserve, send};
  }

  test(tenant + ' 同一预备只在核对原请求或本机同户同场时排除，回滚和过期均无残留', t => {
    const {db, amounts, rooms, reserve} = setup(t);
    assert.throws(() => transaction(db, () => {
      reserve('101', bid, at);
      assert.equal(rooms(at)[roomId].accounts[accountId].bidFen, 400);
      reserve('102', {...bid, accountId: other}, at);
    }), ManagedLimitError);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_step').get().n, 0);
    reserve('101', bid, at);
    const own = amounts.project(view(at), device);
    assert.equal(amounts.supportsGrowth, true);
    assert.equal(managedAmounts(db, {actions: ['disable']}, null).supportsGrowth, false);
    assert.equal(own.settingsVersion, policy.settingsVersion);
    assert.equal(own.policyVersion, policy.policyVersion);
    assert.equal(own.rooms[roomId].accounts[accountId].bidFen, 400);
    assert.equal(own.rooms[roomId].accounts[other].bidFen, 200);
    assert.equal(own.rooms[next].accounts[accountId].bidFen, 100);
    assert.equal(rooms(at)[roomId].accounts[accountId].bidFen, 100);
    const changed = view(at);
    changed.rooms[0].startedAt++;
    assert.equal(amounts.project(changed, device).rooms[roomId].accounts[accountId].bidFen, 100);
    amounts.check(bid, {bidFen: before.bidFen}, at, '101');
    assert.throws(() => amounts.check({...bid, id: '8002'}, before, at, '101'), ManagedLimitError);
    assert.throws(() => amounts.check(bid, {...before, bidFen: 1201}, at, '101'), ManagedLimitError);
    assert.equal(rooms(at + 89_999)[next].accounts[accountId].bidFen, 100);
    assert.equal(rooms(at + 90_000)[roomId].accounts[accountId].bidFen, 400);
  });

  test(tenant + ' 场次增长用量仅投影给本场整组授权且户与主播配对完整的设备', t => {
    const {amounts, rooms, reserve} = setup(t);
    reserve('103', budget, at);
    const {growthUsage} = rooms(at)[roomId];
    assert.equal(growthUsage.receipts.room.budgetFen, 10_000);
    assert.equal(growthUsage.usedBudgetIncreases, 1);
    const changed = view(at);
    changed.rooms[0].awemeId = 'other_anchor';
    const hidden = amounts.project(changed, device).rooms[roomId];
    assert.equal(hidden.accounts[accountId].budgetFen, 10_000);
    assert.deepEqual(hidden.growthUsage.receipts.accounts[accountId].commitments, []);
    assert.equal(hidden.growthUsage.receipts.accounts[accountId].unconfirmed, true);
    const partial = {...view(at), controlAccountIds: [other]};
    const pairs = new Set([accountId]);
    const incomplete = view(at);
    incomplete.rooms[0].dataIssue = 'coverage';
    for (const result of [amounts.project(partial, device), amounts.project(view(at), device, pairs.has.bind(pairs)),
      amounts.project(incomplete, device)]) assert.ok(!Object.hasOwn(result.rooms[roomId], 'growthUsage'));
  });

  test(tenant + ' 网关封存与明确拒绝按原步骤各释放一次，迟到旧回执不影响新预占', t => {
    const {store, ledger, rooms, send} = setup(t);
    const first = send('104', bid, at);
    assert.equal(rooms(at)[roomId].accounts[accountId].bidFen, 100);
    ledger.cancel({...first, now: at + 2});
    const stopped = ledger.receipt(first);
    assert.equal(stopped.state, 'cancelled');
    assert.ok(store.settle('104', 1, 'skipped', null, null, stopped));
    assert.equal(rooms(at + 2)[roomId].accounts[accountId].bidFen, 400);
    const second = send('105', budget, at + 3);
    ledger.markSending({...second, now: at + 5}, policy);
    const receipt = tenant === 'orgbravo' ? {officialRequestId: 'r105', code: 0, ok: false, objectId: projectId} :
      {requestId: 'r105', code: 0, accepted: false, objectId: projectId, responseHash: 'c'.repeat(64)};
    ledger.settle({...second, state: 'rejected', receipt, now: at + 6});
    assert.equal(store.settle('104', 1, 'skipped', null, null, stopped), false);
    assert.throws(() => store.settle('105', 1, 'skipped', null, null, stopped));
    assert.equal(rooms(at + 6)[roomId].accounts[accountId].budgetFen, 10_000);
    const rejected = ledger.receipt(second);
    assert.ok(rejected.rejectionConfirmed);
    assert.ok(store.settle('105', 1, 'skipped', null, null, rejected));
    assert.equal(store.settle('105', 1, 'skipped', null, null, rejected), false);
    const room = rooms(at + 6)[roomId];
    assert.equal(room.accounts[accountId].budgetFen, 20_000);
    assert.equal(room.growthUsage.usedBudgetIncreases, 0);
    assert.equal(room.growthUsage.receipts.accounts[accountId].commitments.length, 0);
  });

  test(tenant + ' 拒绝缺少平台对象证据时保留占用与冲突锁，撤权和跨日不释放', t => {
    const {store, ledger, rooms, send} = setup(t);
    const record = send('108', budget, at);
    ledger.markSending({...record, now: at + 2}, policy);
    ledger.settle({...record, state: 'rejected', receipt: {state: 'rejected'}, now: at + 3});
    const outcome = ledger.receipt(record);
    assert.equal(outcome.state, 'uncertain');
    assert.equal(outcome.rejectionConfirmed, false);
    assert.throws(() => store.settle('108', 1, 'skipped', null, null, outcome));
    store.revoke(midnight, device, '108');
    store.expire(midnight + day);
    assert.equal(store.active(accountId).state, 'pending');
    assert.equal(rooms(midnight + day)[next].accounts[accountId].budgetFen, 10_000);
    assert.equal(rooms(midnight + day)[roomId].growthUsage.usedBudgetIncreases, 1);
  });

  for (const offset of [-1, 0]) test(tenant + ' 未决跨日锁定本户，核实按网关实际发送日及同场累计，距零点 ' + offset + ' 毫秒', t => {
    const {reader, ledger, store, rooms, send} = setup(t);
    const record = send('106', bid, at);
    const sentAt = midnight + offset;
    ledger.markSending({...record, now: sentAt}, policy);
    ledger.settle({...record, state: 'uncertain', receipt: {unconfirmed: true}, now: midnight + 1});
    store.revoke(midnight + 2, device, '106');
    const later = midnight + 120_000;
    store.expire(later);
    const reopened = operationsStore(reader);
    assert.equal(reopened.active(accountId).requestId, '106');
    assert.equal(rooms(later)[next].accounts[accountId].bidFen, 100);
    const observation = {observedAt: later + 1, value: {...before, bidFen: bid.bidFen}};
    ledger.settle({...record, now: observation.observedAt, state: 'verified', receipt: {source: 'gateway', ...observation}});
    const recovered = ledger.receipt(record);
    assert.equal(recovered.sentAt, sentAt);
    assert.ok(reopened.settle('106', 1, 'verified', observation, null, recovered));
    assert.equal(store.active(accountId), undefined);
    const current = rooms(later + 2);
    assert.equal(current[next].accounts[accountId].bidFen, offset === 0 ? 100 : 400);
    assert.equal(current[next].growthUsage.receipts.accounts[accountId].bidFen, offset === 0 ? 300 : 0);
    assert.equal(rooms(midnight + day)[roomId].accounts[accountId].bidFen, 100);
    assert.equal(rooms(midnight + day)[next].accounts[accountId].bidFen, 400);
  });

  test(tenant + ' 旧库只有失败标记无步骤凭证时，同户当日和跨日同场保守占用', t => {
    const {db, rooms} = setup(t);
    const plan = {source: 'managed', target: bid, before, layers: ['project']};
    db.prepare(`INSERT INTO td_control_receipt
      (requestId,deviceId,accountId,owner,plan,createdAt,expiresAt,state,step,sentAt)
      VALUES('107',?,?,'operations:legacy',?,?,?,'skipped',1,?)`)
      .run(device, accountId, JSON.stringify(plan), at, at + 90_000, at);
    assert.equal(rooms(at)[next].accounts[accountId].bidFen, 100);
    assert.equal(rooms(midnight)[roomId].accounts[accountId].bidFen, 100);
    assert.equal(rooms(midnight)[next].accounts[accountId].bidFen, 400);
  });
}
