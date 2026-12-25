import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 项目健康文件分别报告候选总数和已启用户，空名单仍可核对策略', async t => {
    const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
    const {loadProject, releaseVersion, versionDirectory, projectFilename} = await load('project-policy');
    const {startCenter} = await load('server');
    const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'health-' + tenant + '-'));
    const variable = 'AI_OCEAN_' + tenant.toUpperCase() + '_HEALTH_DIRECTORY';
    const prior = process.env[variable];
    let center, source;
    t.after(async () => {
      await center?.close();
      await source?.close();
      if (prior === undefined) delete process.env[variable];
      else process.env[variable] = prior;
      rmSync(root, {recursive:true, force:true});
    });
    process.env[variable] = root;
    const ids = demoAccounts.map(row => row.accountId);
    const policy = {tenant, collectionPaused:false, collectionAccountIds:ids, controlAccountIds:[],
      actions:[], maxBudgetFen:0, maxBidFen:0};
    const config = {directory:join(root, 'data'), collectionAccountIds:ids, port:4328,
      devices:[{id:'admin', accountIds:ids, tokenHash:createHash('sha256').update(randomUUID()).digest('hex'),
        expiresAt: Date.now() + 3_600_000}], adminDeviceIds:['admin']};
    const publication = {actor:'admin', publishedAt:Date.now(), previousPolicyVersion:null,
      previewDigest:createHash('sha256').update(JSON.stringify(policy)).digest('hex')};
    const policyVersion = releaseVersion(policy, config, publication);
    const current = join(root, projectFilename);
    const folder = versionDirectory(current, policyVersion);
    mkdirSync(folder, {recursive:true, mode:0o700});
    for (const [file, data] of [[current, {...policy, policyVersion}], [join(folder, 'publication.json'), publication],
      [join(folder, 'config.json'), config]]) writeFileSync(file, JSON.stringify(data), {mode:0o400});
    const {projectPolicy, parsed} = loadProject(current);
    source = await startDemoSources({now: Date.now, openedAt: Date.now()});
    center = await startCenter({...parsed, port:0, intervalMs:3_600_000, ocean:source.ocean, liveSelection:true,
      maintenanceEnabled:true, projectPolicy});
    await center.center.tick();
    const path = join(root, 'health-' + process.pid + '.json');
    const published = () => lstatSync(path, {throwIfNoEntry: false})?.nlink === 1;
    for (let i = 0; i < 100 && !published(); i++) await wait(50);
    assert.ok(published());
    const report = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(report.policyVersion, policyVersion);
    assert.equal(report.policyCurrent, true);
    assert.equal(report.scopeErrors, 0);
    assert.equal(report.ready, true);
    assert.deepEqual([report.candidates, report.configured, report.accounts, report.selected], [ids.length, 0, 0, 0]);
    execFileSync('python3', ['-IB', '-c', `
import os, runpy, sys
from pathlib import Path
check = runpy.run_path('tools/verify_centers.py')
folder, pid, tenant = Path(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
report = check['health'](folder, os.getuid(), pid)
published = check['policy'](folder, tenant, os.getuid())
def assess(row):
    result = dict(problems=[], pending=[])
    check['assess'](result, tenant, row, None, published, False, row['at'])
    return result['problems']
problems = assess(report)
assert 'policy_mismatch' not in problems and 'directory_report' not in problems, problems
assert 'policy_mismatch' in assess(dict(report, candidates=report['candidates'] - 1))
assert 'directory_report' in assess(dict(report, accounts=report['accounts'] + 1))
`, root, String(process.pid), tenant], {cwd: join(import.meta.dirname, '..')});
  });
}
