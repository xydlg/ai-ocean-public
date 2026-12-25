import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const timeout = {timeout: 15_000};
for (const company of ['orgbravo', 'orgalpha']) {
  for (const whole of [true, false]) {
    test(company + (whole ? ' 整场' : ' 单户') + ' 连续迟到不重置五分钟期限，截止时取消在途分析并释放原授权', timeout, async t => {
      const f = await managedWorkspace(t, company, {whole, delayed: true, detailAge: 70_000});
      await f.start();
      for (let n = 0; n < 3; n++) {
        if (n) await f.advance(n * 120_000);
        await f.until(() => f.requests.length === n + 1);
        if (n === 2) break;
        await f.advance(n * 120_000 + 60_000);
        f.reply();
        const skipped = await f.until(row => row.message.includes('依据已过期'));
        assert.equal(skipped.nextAt, f.origin + (n + 1) * 120_000);
      }
      const active = await f.advance(299_999);
      assert.equal(active.state, 'running');
      assert.equal(f.leases().length, 1);
      f.collect(300_000);
      const ended = await f.status();
      await drain();
      t.diagnostic(JSON.stringify({elapsed: f.now() - f.origin, state: ended.state, message: ended.message,
        leases: f.leases().length, requests: f.requests.length, commands: f.commands}));
      assert.equal(ended.state, 'error');
      assert.equal(ended.nextAt, null);
      assert.match(ended.message, /5 分钟.*停止/u);
      assert.equal(f.requests.at(-1).signal.aborted, true);
      assert.equal(f.leases().length, 0);
      assert.equal(f.commands.at(-1), whole ? 'stopRoom' : 'releaseManaged');
      assert.equal(f.reply(), false);
      assert.equal(f.requests.length, 3);
      assert.equal(ended.actions, 0);
      if (whole) assert.deepEqual(ended.decisionStatus, {phase: 'timeout', startedAt: f.origin, lastDecision: null,
        lastDecisionAt: null, deadlineAt: f.origin + 300_000});
      else assert.equal(ended.decisionStatus, undefined);
    });
  }

  test(company + ' 整场连续选择不可执行预算时停止，不把跳过当作维持', timeout, async t => {
    const f = await managedWorkspace(t, company, {budget: true});
    await f.start();
    for (let n = 0; n <= 4; n++) {
      if (n) await f.advance(n * 60_000);
      if (!(n % 2)) await f.until(row => row.nextAt > f.now() && row.message.includes('超出本场可执行范围'));
    }
    f.collect(300_000);
    const ended = await f.status();
    await drain();
    t.diagnostic(JSON.stringify({elapsed: f.now() - f.origin, state: ended.state, message: ended.message,
      leases: f.leases().length, requests: f.requests.length, commands: f.commands}));
    assert.equal(ended.state, 'error');
    assert.equal(ended.decisionStatus.lastDecisionAt, null);
    assert.match(ended.message, /5 分钟.*停止/u);
    assert.equal(f.leases().length, 0);
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.reads, ['summary', undefined, undefined, undefined]);
    assert.equal(ended.actions, 0);
  });
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 整场只沿用经新鲜证据复核的维持，缺读、恢复后过期和迟到结果都不延长保护期', timeout, async t => {
    const f = await managedWorkspace(t, company, {delayed: true, detailAge: 70_000});
    await f.start();
    await f.until(() => f.requests.length === 1);
    f.collect(49_999);
    assert.equal(f.reply(), true);
    const first = await f.until(row => row.message.includes('维持'));
    assert.deepEqual(first.decisionStatus, {startedAt: f.origin, phase: 'decided', lastDecision: 'hold',
      lastDecisionAt: f.now(), deadlineAt: f.now() + 300_000});
    first.decisionStatus.deadlineAt = 1;
    await f.advance(90_000);
    await f.advance(120_000);
    const maintained = await f.until(row => row.message.includes('跳过'));
    const expected = {startedAt: f.origin, phase: 'decided', lastDecision: 'unchanged',
      lastDecisionAt: f.now(), deadlineAt: f.now() + 300_000};
    assert.deepEqual(maintained.decisionStatus, expected);
    assert.equal(f.requests.length, 1);
    await f.advance(180_000);
    await f.advance(240_000, {age: 120_000});
    const pending = await f.until(row => row.nextAt === f.now() + 5000);
    assert.deepEqual(pending.decisionStatus, {...expected, phase: 'waiting'});
    assert.equal(f.requests.length, 1);
    f.collect(245_000);
    await f.until(() => f.requests.length === 2);
    await f.advance(295_000);
    assert.equal(f.reply(), true);
    const expired = await f.until(row => row.message.includes('依据已过期'));
    assert.deepEqual(expired.decisionStatus, {...expected, phase: 'waiting'});
    await f.advance(365_000);
    await f.until(() => f.requests.length === 3);
    await f.advance(419_999);
    f.collect(420_000);
    f.reply();
    await drain();
    const ended = await f.status();
    assert.equal(ended.state, 'error');
    assert.deepEqual(ended.decisionStatus, {...expected, phase: 'timeout'});
    assert.equal(ended.nextAt, null);
    assert.equal(f.leases().length, 0);
    assert.deepEqual(f.reads, ['summary', undefined, undefined, undefined, 'summary', undefined, undefined]);
  });

  test(company + ' 缺少素材只读分析，明确标识等待，人工停止后不再续租', timeout, async t => {
    const f = await managedWorkspace(t, company);
    f.collect(0, {issue: 'materialsMarketing'});
    await f.start();
    const waiting = await f.until(row => row.message.includes('仅支持只读分析'));
    assert.deepEqual(waiting.decisionStatus, {startedAt: f.origin, phase: 'readOnly', lastDecision: null,
      lastDecisionAt: null, deadlineAt: f.origin + 300_000});
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.reads, ['summary']);
    await f.desk.stopRoom(waiting.roomId);
    const ended = await f.status();
    assert.equal(ended.decisionStatus.phase, 'ended');
    assert.equal(ended.state, 'stopped');
    assert.equal(f.leases().length, 0);
  });

  test(company + ' 单户每轮重核同值新采样，连续六分钟只分析一次且保持原回执字段', timeout, async t => {
    const f = await managedWorkspace(t, company, {whole: false});
    await f.start();
    await f.until(row => row.message.includes('维持'));
    for (let n = 1; n <= 6; n++) {
      await f.advance(n * 60_000);
      if (n % 2) continue;
      const row = await f.until(session => session.nextAt > f.now() && session.message.includes('跳过'));
      assert.equal(row.decisionStatus, undefined);
      assert.equal(row.state, 'running');
    }
    assert.equal(f.leases().length, 1);
    assert.equal(f.requests.length, 1);
  });
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 旧摘要不能用自己的生成时间证明当前仍在播，未来摘要也不受理', async t => {
    const f = await managedWorkspace(t, company);
    const {managedRoom, roomIdentity} = await import(`../${company}/src/${company}/room-managed.mjs`);
    const view = f.view(), [room] = view.rooms;
    const check = elapsed => managedRoom(view, room, roomIdentity(room), f.now() + elapsed);
    assert.equal(check(119_999), room);
    assert.throws(() => check(120_000), {status: 409});
    assert.throws(() => check(-1), {status: 409});
    assert.equal(f.commands.length, 0);
  });
}
