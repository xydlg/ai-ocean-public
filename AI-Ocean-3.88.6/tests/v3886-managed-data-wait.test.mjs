import test from 'node:test';
import assert from 'node:assert/strict';
import {managedWorkspace} from './v384-managed-workspace.mjs';

for (const company of ['orgalpha', 'orgbravo']) {
  test(company + ' 同场数据缺项超过五分钟，原租约只读，完整采集后重新判断', {timeout: 35_000}, async t => {
    const f = await managedWorkspace(t, company);
    await f.start();
    const first = await f.until(row => row.decisionStatus.phase === 'decided');
    assert.equal(f.requests.length, 1);
    const reads = f.reads.length;
    for (let n = 1; n <= 7; n++) {
      await f.advance(n * 60_000, {issue: 'materialsMarketing'});
      const row = await f.until(row => row.waiting);
      assert.equal(row.state, 'running');
      assert.equal(row.runId, first.runId);
      assert.equal(row.decisionStatus.phase, 'waiting');
      assert.equal(row.decisionStatus.lastDecisionAt, first.decisionStatus.lastDecisionAt);
      assert.equal(row.actions, 0);
      assert.equal(f.leases().length, 1);
      assert.equal(f.reads.length, reads);
      assert.equal(f.requests.length, 1);
      assert.deepEqual(f.commands, ['startRoom', ...Array(n).fill('renewRoom')]);
    }
    await f.advance(480_000, {spendFen: 1900, count: 3});
    const after = await f.until(row => row.decisionStatus.phase === 'decided' && row.decisionStatus.lastDecisionAt === f.now());
    assert.equal(after.runId, first.runId);
    assert.equal(after.waiting, undefined);
    assert.equal(f.requests.length, 2);
    assert.equal(after.actions, 0);
    assert.deepEqual(f.commands, ['startRoom', ...Array(8).fill('renewRoom')]);
    await f.desk.stopRoom(first.roomId);
    assert.equal(f.leases().length, 0);
  });

  test(company + ' 正在分析时数据异常，撤销旧判断，等待中手动停止后恢复数据也不重启', {timeout: 15_000}, async t => {
    const f = await managedWorkspace(t, company, {delayed: true});
    await f.start();
    const first = await f.until(() => f.requests.length === 1);
    await f.advance(30_000, {issue: 'materialsMarketing'});
    await f.until(row => row.waiting && f.requests[0].signal.aborted);
    f.reply();
    await f.desk.stopRoom(first.roomId);
    f.collect(90_000, {spendFen: 2200});
    const row = await f.status();
    assert.equal(row.state, 'stopped');
    assert.equal(row.waiting, undefined);
    assert.equal(row.decisionStatus.lastDecisionAt, null);
    assert.equal(f.leases().length, 0);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.commands, ['startRoom', 'renewRoom', 'stopRoom']);
  });
}
