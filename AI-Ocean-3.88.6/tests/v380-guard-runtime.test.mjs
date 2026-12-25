import assert from 'node:assert/strict';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const {applyProject, operationCounts} = await import('../' + tenant + '/src/' + tenant + '/project-runtime.mjs');

  test(tenant + ' 试投开启已回读且没有托管租约时仍须排空，暂停核实后才可切换项目', async t => {
    const f = await openGuard(t, tenant, {enabled: false, orders: 0, spendFen: 0});
    const apply = () => applyProject(f.db, f.projectPolicy, [], f.now());
    const counters = () => operationCounts(f.db, f.now());
    const request = {...f.grant, enabled: true, action: 'trial', limitFen: f.grant.budgetFen, durationMinutes: 2};
    await f.funds(request);
    await f.safety.idle();
    const [trial] = (await f.list()).trials;
    assert.equal(trial.state, 'running');
    assert.deepEqual(counters(), {singleLeases: 0, roomLeases: 0, unresolved: 0, twoStep: 0, armed: 1, policies: 0, flights: 0});
    assert.throws(apply, /推迟切换/u);
    assert.deepEqual(f.writes().map(row => row.command.enabled), [true]);
    await f.funds({action: 'stopTrial', trialId: trial.trialId});
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state, 'stopped');
    assert.ok(Object.values(counters()).every(value => value === 0));
    apply();
    assert.equal(f.db.prepare('SELECT version FROM td_project_publication').get().version, f.projectPolicy.policyVersion);
    assert.deepEqual(f.writes().map(row => row.command.enabled), [true, false]);
  });
}
