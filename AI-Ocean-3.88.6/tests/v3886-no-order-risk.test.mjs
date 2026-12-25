import assert from 'node:assert/strict';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const minute = 60_000;

for (const company of ['orgbravo', 'orgalpha']) {
  const {sample, breach} = await import('../' + company + '/src/' + company + '/risk.mjs');

  function measure(f, prior) {
    const view = f.snapshot('desk', [f.configure.accountId]);
    return sample(view, f.configure, prior, f.now());
  }

  test(company + ' 开播十分钟首次读到一分消耗，零转化不追溯计时，金额上限独立生效', async t => {
    const f = await openGuard(t, company, {spendFen: 0, orders: 0});
    f.report({advanceMs: 7 * minute});
    const zero = measure(f, null).state;
    f.report({advanceMs: minute, spendFen: 1});
    const first = measure(f, null).state;
    const next = measure(f, zero).state;
    const limits = {...f.configure, noOrderMinutes: 5};
    assert.equal(breach(first, limits), null);
    assert.equal(first.since, null);
    assert.equal(first.lastConversionAt, null);
    assert.equal(next.since, f.now() - minute);
    assert.equal(breach(next, limits), null);
    assert.equal(breach(first, {...limits, noOrderSpendFen: 1}), 'noOrder');
    const data = await f.funds({...limits, noOrderSpendFen: 1});
    assert.equal(data.alerts[0]?.code, 'noOrder');
    assert.equal(data.policies[0].status, 'blocked');
    assert.equal(data.policies[0].noOrderAccruedFen, 1);
    assert.deepEqual(f.writes(), []);
  });

  test(company + ' 连续十分钟零转化，每分钟增长才触发时长上限，零消耗不触发', async t => {
    for (const initial of [0, 1000]) {
      const f = await openGuard(t, company, {spendFen: initial, orders: 0});
      const limits = {...f.configure, noOrderMinutes: 10};
      const since = f.now();
      let state = measure(f, null).state;
      for (let i = 1; i <= 10; i++) {
        f.report({advanceMs: minute, spendFen: initial ? initial + i : 0});
        state = measure(f, state).state;
        assert.equal(state.since, initial ? since : null);
        assert.equal(state.lastConversionAt, null);
        assert.equal(breach(state, limits), initial && i === 10 ? 'noOrder' : null);
      }
    }
  });

  test(company + ' 新增转化后一次增长再持平，最近转化时间保留，连续消耗须重新累计', async t => {
    const f = await openGuard(t, company, {spendFen: 0, orders: 0});
    await f.funds({...f.configure, noOrderMinutes: 5});
    const origin = f.now();
    async function advance(spendFen, orders, advanceMs) {
      f.report({advanceMs, spendFen, orders});
      f.safety.tick();
      f.safety.tick();
      const {alerts, policies: [policy]} = await f.list();
      assert.equal(policy.noOrderThrough, f.now());
      assert.equal(policy.lastConversionAt, origin + minute);
      assert.equal(policy.noOrderAccruedFen, spendFen - 1);
      return {alerts, policy};
    }
    for (const [amount, expected] of [[1, null], [2, origin + minute], [2, null], [2, null], [2, null], [2, null]]) {
      const {alerts, policy} = await advance(amount, 1, minute);
      assert.deepEqual(alerts, []);
      assert.equal(policy.noOrderSince, expected);
    }
    const start = f.now();
    for (const [index, delta] of [minute, minute, minute, minute, minute - 1, 1].entries()) {
      const {alerts, policy} = await advance(3 + index, 1, delta);
      const reached = f.now() === start + 5 * minute;
      assert.equal(policy.noOrderSince, start);
      assert.deepEqual(alerts.map(item => item.code), reached ? ['noOrder'] : []);
      assert.equal(policy.status, reached ? 'blocked' : 'active');
    }
    assert.deepEqual(f.writes(), []);
  });

  test(company + ' 断采重建连续消耗区间，停耗与断采不清除金额，补回转化重设金额基线', async t => {
    const f = await openGuard(t, company, {spendFen: 100, orders: 1});
    const limits = {...f.configure, noOrderMinutes: 3, noOrderSpendFen: 100};
    let prior = measure(f, null).state;
    assert.equal(prior.lastConversionAt, null);
    function advance(spendFen, orders, advanceMs) {
      f.report({advanceMs, spendFen, orders});
      const {state, code} = measure(f, prior);
      assert.equal(code, undefined);
      prior = state;
      return state;
    }
    assert.equal(advance(150, 1, minute).since, f.now() - minute);
    const repeated = measure(f, prior).state;
    assert.equal(repeated.since, prior.since);
    const gap = advance(199, 1, 2 * minute);
    assert.equal(gap.since, null);
    assert.equal(breach(gap, limits), null);
    const increased = advance(200, 1, minute);
    assert.equal(increased.since, f.now() - minute);
    assert.equal(breach(increased, limits), 'noOrder');
    const flat = advance(200, 1, minute);
    assert.equal(flat.since, null);
    assert.equal(breach(flat, limits), 'noOrder');
    const recovered = advance(200, 2, minute);
    assert.equal(recovered.since, null);
    assert.equal(recovered.lastConversionAt, f.now());
    assert.equal(recovered.baseFen, 200);
    assert.equal(breach(recovered, limits), null);
    assert.equal(breach(advance(299, 2, minute), limits), null);
    assert.equal(breach(advance(300, 2, 2 * minute), limits), 'noOrder');
    assert.equal(prior.since, null);
    assert.equal(prior.lastConversionAt, recovered.lastConversionAt);
  });

  test(company + ' 时长告警停止托管后保留独立止损，停耗后再次达到止损金额只暂停一次', async t => {
    const f = await openGuard(t, company, {orders: 0, spendFen: 0, trial: false});
    await f.funds({...f.configure, noOrderMinutes: 1});
    await f.funds(f.grant);
    for (const amount of [1, 1]) {
      f.report({spendFen: amount, advanceMs: minute});
      f.safety.patrol();
      await f.safety.idle();
      const {alerts, grants, policies} = await f.list();
      assert.equal(alerts[0].code, 'noOrder');
      assert.equal(policies[0].status, 'blocked');
      assert.equal(grants[0].status, 'armed');
      assert.equal(f.safety.monitoredAccounts(f.now()).has(f.configure.accountId), true);
      assert.deepEqual(f.writes(), []);
    }
    f.report({spendFen: f.grant.limitFen, advanceMs: minute});
    f.safety.patrol();
    await f.safety.idle();
    f.safety.patrol();
    await f.safety.idle();
    assert.equal((await f.list()).grants[0].status, 'verified');
    assert.deepEqual(f.writes().map(row => row.command.enabled), [false]);
    assert.equal(f.read().standard[0].enabled, false);
  });

  test(company + ' 采样超期或计数回退拒绝沿用旧状态，跨北京时间零点结束原策略', async t => {
    const f = await openGuard(t, company, {spendFen: 100, orders: 1});
    const initial = measure(f, null).state;
    f.report({spendFen: 101, advanceMs: minute});
    const current = measure(f, initial).state;
    assert.equal(current.since, initial.counters.through);
    const lower = await openGuard(t, company, {spendFen: 100, orders: 1});
    lower.report({advanceMs: minute + 1});
    assert.deepEqual(measure(lower, current), {code: 'stale'});
    f.report({spendFen: 100, advanceMs: minute});
    const peak = measure(f, current).state;
    assert.equal(peak.since, null);
    assert.equal(peak.counters.spendFen, current.counters.spendFen);
    f.advance(2 * minute);
    assert.deepEqual(measure(f, current), {code: 'stale'});
    f.report({advanceMs: 14 * 3_600_000, spendFen: 102});
    assert.deepEqual(measure(f, current), {code: 'ended'});
    assert.equal(measure(f, null).state.since, null);
  });
}
