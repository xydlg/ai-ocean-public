import assert from 'node:assert/strict';
import test from 'node:test';
import {managedSwitchIssue, readManagedPolicy} from '../src/simple/anchor-policy.mjs';
import {evidenceLifetimeMs} from '../src/dashboard/analysis-evidence.mjs';

const at = Date.UTC(2026, 11, 8, 12);
const policy = readManagedPolicy({allowEnable: true, allowPause: true, targetCostFen: 1000, spendAlertFen: 20_000});
const fresh = () => ({activeSession: {startedAt: at - 3_600_000},
  businessOrders: {status: 'ready', asOf: at, partial: false, count: 3},
  metrics: {sessionPaid: 3, partial: false, sessionSpendFen: 3000}});

test('主播托管条件保持历史缺省，明确开启时要求两个精确的经营值和授权方向', () => {
  assert.equal(readManagedPolicy(undefined), null);
  assert.deepEqual(readManagedPolicy({allowEnable: false, allowPause: true}),
    {allowEnable: false, allowPause: true, targetCostFen: null, spendAlertFen: null});
  for (const input of [null, [], {}, {...policy, allowPause: false, allowEnable: false},
    {...policy, targetCostFen: null}, {...policy, spendAlertFen: -1}, {...policy, allowEnable: 'true'},
    {...policy, targetCostFen: 0.5}, {...policy, spendAlertFen: Number.MAX_SAFE_INTEGER + 1}, {...policy, extra: true}]) {
    assert.throws(() => readManagedPolicy(input), {status: 400});
  }
});

test('企业乙本场成本及警戒线仅约束开启，覆盖、时效或方向变化即时撤回许可', () => {
  assert.equal(managedSwitchIssue(policy, fresh(), 'enable', at), null);
  assert.equal(managedSwitchIssue(null, {}, 'enable', at), null);
  for (const mutate of [
    v => { v.metrics.sessionSpendFen++; }, // Over target even though rounding displays the target.
    v => { v.metrics.sessionSpendFen = policy.spendAlertFen; },
    v => { v.metrics.sessionSpendFen = null; },
    v => { v.metrics.partial = true; },
    v => { v.businessOrders.count = 4; },
    v => { v.businessOrders.status = 'stale'; },
    v => { v.businessOrders.partial = true; },
    v => { v.businessOrders.asOf -= evidenceLifetimeMs; },
    v => { v.businessOrders.asOf++; },
    v => { v.businessOrders.count = v.metrics.sessionPaid = 0; },
    v => { v.activeSession = null; },
  ]) {
    const view = fresh();
    mutate(view);
    assert.ok(managedSwitchIssue(policy, view, 'enable', at));
    assert.equal(managedSwitchIssue(policy, view, 'pause', at), null);
  }
  assert.ok(managedSwitchIssue({...policy, allowPause: false}, fresh(), 'pause', at));
  assert.ok(managedSwitchIssue({...policy, allowEnable: false}, fresh(), 'enable', at));
});
