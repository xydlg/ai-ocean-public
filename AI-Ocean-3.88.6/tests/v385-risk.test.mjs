import assert from 'node:assert/strict';
import test from 'node:test';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const minute = 60_000;
const timeout = {timeout: 25_000};
const warning = /请人工复核/u;

async function cycle(f, sample) {
  const elapsed = f.now() - f.origin;
  await f.advance(elapsed + minute, sample);
  await f.advance(elapsed + 2 * minute, sample);
  return f.until(row => row.nextAt > f.now() && (row.decisionStatus ? row.decisionStatus.lastDecisionAt === f.now() :
    f.requests.at(-1)?.at === f.now() && row.message.includes('维持') || row.message.includes('跳过')));
}

for (const company of ['orgbravo', 'orgalpha']) {
  const conversion = company === 'orgbravo' ? '实单' : '归因付费';
  for (const whole of [true, false]) {
    test(company + (whole ? ' 整场零转化' : ' 单户成本超标') + ' 连续维持后提示人工复核，保留减量、续租和人工接管', timeout, async t => {
      const count = whole ? 0 : 1;
      const sample = spendFen => ({spendFen, count, paid: company === 'orgbravo' ? 8 : count});
      const f = await managedWorkspace(t, company, {whole, initial: sample(1800)});
      await f.start();
      await f.until(row => row.message.includes('维持'));
      for (const amount of [2600, 3000]) assert.doesNotMatch((await cycle(f, sample(amount))).message, warning);
      const row = await cycle(f, sample(3800));
      assert.match(row.message, warning);
      assert.match(row.message, /20\.00 元.*已限制放量.*未自动暂停广告.*广告仍可能继续消耗/u);
      assert.ok(row.message.includes('未新增' + conversion));
      assert.ok(row.message.includes(whole ? '本场尚无' + conversion : '成本超过目标'));
      const {input, instructions} = f.requests.at(-1);
      assert.match(instructions, /连续 3 个核算区间.*新增消耗 2000 分.*减量/u);
      if (whole) {
        assert.equal(input.允许放量, false);
        assert.ok(input.广告户[0].当日广告[0].允许操作.includes('pause'));
      } else {
        assert.equal(input.当日授权对象[0].允许开启, false);
        assert.equal(input.当日授权对象[0].允许暂停, true);
      }
      assert.equal(row.actions, 0);
      assert.equal(row.state, 'running');
      const unchanged = await cycle(f, sample(3800));
      assert.match(unchanged.message, warning);
      assert.match(unchanged.message, /跳过/u);
      assert.equal(f.requests.length, 4);
      assert.equal(f.leases().length, 1);
      if (!whole) {
        const recovered = await cycle(f, {spendFen: 3900, count: 2, paid: company === 'orgbravo' ? 8 : 2});
        assert.doesNotMatch(recovered.message, warning);
        assert.doesNotMatch(f.requests.at(-1).instructions, /个核算区间/u);
      }
      await f.desk.stopRoom(row.roomId);
      const ended = await f.status();
      assert.equal(ended.state, 'stopped');
      assert.doesNotMatch(ended.message, warning);
      assert.equal(f.leases().length, 0);
      assert.equal(f.commands.at(-1), whole ? 'stopRoom' : 'releaseManaged');
    });
  }

  test(company + ' 零转化的零星消耗、同值和新增转化均不累计为危险维持', timeout, async t => {
    const initial = {spendFen: 800, count: 0};
    const f = await managedWorkspace(t, company, {initial});
    await f.start();
    await f.until(row => row.message.includes('维持'));
    for (const [spendFen, count] of [[801, 0], [802, 0], [803, 0], [803, 0], [2900, 0], [3000, 0], [3900, 1]]) {
      const row = await cycle(f, {spendFen, count});
      assert.equal(row.state, 'running');
      assert.doesNotMatch(row.message, warning);
    }
    assert.equal(f.requests.length, 7);
    assert.doesNotMatch(f.requests.at(-1).instructions, /个核算区间/u);
  });

  test(company + ' 恢复缺读后重新累计，不能把采集缺口当作连续维持', timeout, async t => {
    const f = await managedWorkspace(t, company, {initial: {count: 0}});
    await f.start();
    await f.until(row => row.message.includes('维持'));
    for (const spendFen of [2500, 3000]) await cycle(f, {spendFen, count: 0});
    await f.advance(5 * minute, {spendFen: 3000, count: 0, age: minute});
    await f.advance(6 * minute, {spendFen: 3800, count: 0, age: 2 * minute});
    await f.until(row => row.decisionStatus.phase === 'waiting');
    f.collect(6 * minute + 5000, {spendFen: 3800, count: 0});
    const fresh = await f.until(row => row.decisionStatus.lastDecisionAt === f.now());
    assert.doesNotMatch(fresh.message, warning);
    assert.doesNotMatch(f.requests.at(-1).instructions, /个核算区间/u);
    assert.equal(f.requests.length, 4);
  });

  test(company + ' 同期成本恰好达标且总额未到时，连续维持仅提供消耗增量', timeout, async t => {
    const f = await managedWorkspace(t, company);
    await f.start();
    await f.until(row => row.message.includes('维持'));
    for (const spendFen of [2600, 3300, 4000]) assert.doesNotMatch((await cycle(f, {spendFen})).message, warning);
    assert.match(f.requests.at(-1).instructions, /共新增消耗 2200 分/u);
    assert.doesNotMatch(f.requests.at(-1).instructions, /优先核对已授权的减量操作/u);
  });

  test(company + ' 影子模式在目标总消耗处提示风险，明确仅观察且无真实调控', timeout, async t => {
    const f = await managedWorkspace(t, company, {shadow: true, targetOrders: 2});
    await f.start();
    await f.until(row => row.strategy?.state === 'shadow');
    for (const spendFen of [2600, 3200]) assert.doesNotMatch((await cycle(f, {spendFen})).message, warning);
    const row = await cycle(f, {spendFen: 4000});
    assert.equal(row.state, 'running');
    assert.equal(row.decisionStatus.lastDecision, 'shadow');
    assert.match(row.message, /人工复核.*已达到目标总消耗.*影子模式仅观察.*广告仍可能继续消耗/u);
    assert.doesNotMatch(row.message, /已限制放量/u);
    assert.equal(row.actions, 0);
    assert.equal(f.leases().length, 1);
  });
}
