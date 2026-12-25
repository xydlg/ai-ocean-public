import assert from 'node:assert/strict';
import test from 'node:test';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const clock = at => new Date(at + 8 * 3600_000).toISOString().slice(11, 19);

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 数据等待隐藏失效判断期限，恢复后按中心确认时间重新核验', {timeout: 15_000}, async t => {
    const {decisionProgress, managedReadiness} = await import('../' + company + '/src/' + company + '/web/desk.js');
    const f = await managedWorkspace(t, company);
    await f.start();
    const first = await f.until(row => row.decisionStatus.phase === 'decided');
    await f.advance(30_000, {issue: 'materialsMarketing'});
    const waiting = await f.until(row => row.waiting);
    const {accounts, asOf, rooms: [room]} = f.view();
    const data = managedReadiness({room, accounts: accounts.map(account => ({account})), asOf, now: f.now(),
      midnight: f.origin - 12 * 3600_000, checks: [], mode: 'managed', job: waiting, session: waiting, clock});
    assert.match(data.state, /等待数据恢复.*禁止新增操作/u);
    assert.match(data.progress.record, /等待数据恢复.*禁止新增操作/u);
    const late = decisionProgress(waiting, first.decisionStatus.deadlineAt + 1, clock);
    assert.equal(late.expired, false);
    assert.doesNotMatch([late.elapsed, late.record, data.note].join(' '), /期限|超时|12:05:00|5 分钟/u);
    await f.advance(60_000);
    const resumed = await f.until(row => row.decisionStatus.resumedAt === f.now() && !row.waiting);
    assert.equal(resumed.runId, first.runId);
    const {resumedAt, deadlineAt} = resumed.decisionStatus;
    const inspect = changes => decisionProgress({...resumed, decisionStatus: {...resumed.decisionStatus, ...changes}}, f.now(), clock);
    assert.equal(deadlineAt, resumedAt + 300_000);
    assert.match(inspect({}).record, /数据恢复 12:01:00.*判断期限 12:06:00/u);
    for (const invalid of [{resumedAt: f.origin - 1, deadlineAt: f.origin + 299_999},
      {resumedAt: resumedAt + 1, deadlineAt: deadlineAt + 1}, {deadlineAt: deadlineAt - 1},
      {observedAt: resumedAt - 1, observationUntil: resumedAt + 60_000, deadlineAt: deadlineAt - 1}]) {
      assert.equal(inspect(invalid), null);
    }
    assert.equal(f.requests.length, 1);
    assert.equal(resumed.actions, 0);
  });
}
