import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';
import {fileURLToPath} from 'node:url';

const verify = `
import json, runpy, sqlite3, sys
v = runpy.run_path(sys.argv[1])
db = sqlite3.connect("file:" + sys.argv[2] + "?mode=ro&immutable=1", uri=True)
db.row_factory = sqlite3.Row
db.executescript("PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;")
tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
try:
    v['check_steps'](db,int(sys.argv[3]))
    if 'td_cold_trial' in tables:
        v['check_trials'](db,int(sys.argv[3]))
    v['check_experiments'](db,tables,int(sys.argv[3]))
    print('ok')
except v['InvalidState'] as error:
    print(str(error))
finally:
    db.close()
`;

function validate(t, db, verifier, now) {
  const dir = mkdtempSync(join(tmpdir(), 'ocean-verify-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  let revision = 0;
  return function inspect(expected) {
    const path = join(dir, 'snapshot-' + ++revision + '.sqlite');
    db.prepare('VACUUM INTO ?').run(path);
    const p = spawnSync('python3', ['-IB','-c',verify,verifier,path,String(now)],
      {encoding:'utf8',timeout:20000});
    assert.equal(p.status,0,p.stderr);
    assert.equal(p.stdout.trim(),expected);
  };
}

for (const tenant of ['orgbravo','orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const verifier = fileURLToPath(new URL('../' + tenant + '/deploy/' + tenant + '-v2/ops/verify-state.py', import.meta.url));
  test(tenant + ' 备份校验保留原请求审批与实验分配，拒绝步骤和分组被篡改', async t => {
    const {createGrowthExperiment} = await load('experiment-center');
    const {controlStore} = await load('control-store');
    const {transaction} = await load('../runtime/transaction');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const now = Date.now();
    const policyVersion = 'a'.repeat(64), accountId = '7321', roomId = '601', projectId = '829';
    const experiment = createGrowthExperiment(db);
    const membership = {roomId, accountIds: [accountId], startedAt: now - 60_000, at: now,
      targetCostFen: 3000, targetOrders: 20, growth: {trial: 'aa', mode:'first', policyVersion}};
    transaction(db, () => experiment.enroll(membership));
    const store = controlStore(db);
    const plan = {identity: {accountId, projectId}, before: {projectId, budgetFen: 200000},
      target: {roomId, accountId, edition:'standard', id:projectId, budgetFen:210000},
      policyVersion, source:'managed', layers:['project']};
    const owner = 'operations:verify';
    store.reserve('2001', 'device', owner, plan, now, now + 60_000);
    assert.equal(store.claim('2001', owner, now), true);
    assert.equal(store.send('2001', owner, 0, now, now + 5000), true);
    const inspect = validate(t, db, verifier, now);
    inspect('ok');
    db.exec("UPDATE td_growth_cluster SET arm=CASE arm WHEN 'control' THEN 'assisted' ELSE 'control' END");
    inspect('invalid_assignment_group');
    db.exec("UPDATE td_control_step SET approvalDigest=lower(hex(randomblob(32)))");
    inspect('invalid_step_approval');
    db.exec("ALTER TABLE td_control_step RENAME COLUMN state TO status");
    inspect('invalid_operational_schema');
  });
  test(tenant + ' 试投暂停的双向回执可备份，篡改试投额度后拒绝', async t => {
    const f = await openGuard(t, tenant, {enabled: false, spendFen: 0, orders: 0});
    await f.funds({...f.configure, noOrderMinutes: 30, durationMinutes: 30});
    await f.funds({action:'trial', roomId:'382', accountId:'381', edition:'standard', id:'383', projectId:'383',
      budgetFen:50_000, limitFen:50_000, durationMinutes:2, enabled:true});
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state, 'running');
    validate(t, f.db, verifier, f.now())('ok');
    f.report({advanceMs: 1000, spendFen: 100, orders: 1});
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state,'stopped');
    const inspect = validate(t, f.db, verifier, f.now());
    inspect('ok');
    f.db.exec("UPDATE td_cold_trial SET plan=json_set(plan,'$.guard.limitFen',1)");
    inspect('invalid_trial_binding');
  });
}
