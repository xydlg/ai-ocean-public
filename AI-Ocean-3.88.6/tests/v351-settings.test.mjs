import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {backup} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');

  for (const authorized of [false, true]) test(tenant + (authorized ? ' 有' : ' 无') +
    '固定上限时，管理员可按项保存和清空托管上调上限，旧版本、越权和错误金额均不覆盖', async t => {
    const {startCenter} = await load('server');
    const {loadProject, releaseVersion, versionDirectory, projectFilename} = await load('project-policy');
    const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
    const root = await mkdtemp(join(await realpath(tmpdir()), 'limits-'));
    let server, source;
    t.after(async () => {
      await server?.close();
      await source?.close();
      await rm(root, {recursive: true, force: true});
    });
    const ids = demoAccounts.map(row => row.accountId);
    const tokens = {admin: randomBytes(32).toString('hex'), reader: randomBytes(32).toString('hex')};
    const devices = Object.entries(tokens).map(([id, token]) => ({id, accountIds: ids,
      tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: Date.now() + 3600_000}));
    const config = {directory: join(root, 'center'), collectionAccountIds: ids, port: 4328, devices, adminDeviceIds: ['admin']};
    const bidFen = {maxValueFen: 2000, maxIncreaseFen: 200, maxIncreaseBps: 500, maxRoomIncreaseFen: 500, maxAccountIncreaseFen: 300};
    const bound = {...bidFen, maxValueFen: 1500};
    const policy = {tenant, collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
      actions: ['budgetFen', 'bidFen'], maxBudgetFen: 300000, maxBidFen: 1500, ...(authorized && {managedLimits: {bidFen}})};
    const publication = {actor: 'admin', publishedAt: Date.now(), previousPolicyVersion: null,
      previewDigest: createHash('sha256').update(JSON.stringify(policy)).digest('hex')};
    const policyVersion = releaseVersion(policy, config, publication);
    const file = join(root, projectFilename);
    const folder = versionDirectory(file, policyVersion);
    await mkdir(folder, {recursive: true, mode: 0o700});
    for (const [path, body] of [[file, {...policy, policyVersion}], [join(folder, 'publication.json'), publication],
      [join(folder, 'config.json'), config]]) await writeFile(path, JSON.stringify(body), {mode: 0o400});
    const {projectPolicy, parsed} = loadProject(file);
    source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
    async function start() {
      server = await startCenter({...parsed, projectPolicy, port: 0, intervalMs: 3_600_000, ocean: source.ocean, liveSelection: true});
      await server.center.tick();
    }
    await start();
    async function send(who, request, status) {
      const response = await fetch(server.url + '/api/control', {method: 'POST',
        headers: {authorization: 'Bearer ' + tokens[who], 'content-type': 'application/json'},
        body: JSON.stringify({action: 'workspace', domain: 'limits', request}), signal: AbortSignal.timeout(5000)});
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result.data;
    }
    const read = () => send('admin', {action: 'read'}, 200);
    const first = await read();
    assert.deepEqual(first.manual, {});
    assert.deepEqual(first.defaults, {});
    assert.deepEqual(first.effective, authorized ? {bidFen: bound} : {});
    assert.equal(first.days, 60);
    await send('reader', {action: 'read'}, 403);
    const save = (version, manual) => ({action: 'save', version, manual});
    const partial = {bidFen: {maxIncreaseBps: 300}};
    await send('reader', save(first.version, partial), 403);
    for (const bad of [-2, 0, 10001, '300', 1.25, null]) {
      await send('admin', save(first.version, {bidFen: {maxIncreaseBps: bad}}), 400);
    }
    await send('admin', save(first.version, {rate: {maxValueFen: 25}}), 400);
    const second = await send('admin', save(first.version, partial), 200);
    assert.deepEqual(second.manual, partial);
    assert.deepEqual(second.effective, authorized ? {bidFen: {...bound, ...partial.bidFen}} : {});
    await send('admin', save(first.version, {}), 409);
    const rule = {maxValueFen: 1800, maxIncreaseFen: 100, maxIncreaseBps: 300, maxRoomIncreaseFen: 400, maxAccountIncreaseFen: 200};
    const third = await send('admin', save(second.version, {bidFen: rule}), 200);
    assert.deepEqual(third.effective, authorized ? {bidFen: {...rule, maxValueFen: 1500}} : {});
    const {validLimitReply} = await load('client-workspace');
    const request = save(second.version, {bidFen: rule});
    assert.ok(validLimitReply(third, request));
    assert.ok(!validLimitReply({...third, effective: {bidFen: rule}}, request));
    await server.close();
    server = null;
    await start();
    const next = await read();
    assert.deepEqual(next.manual, {bidFen: rule});
    assert.deepEqual(next.effective, third.effective);
    assert.equal(next.version, third.version);
    const reset = await send('admin', save(next.version, {}), 200);
    assert.deepEqual(reset.effective, first.effective);
    assert.deepEqual(reset.manual, {});
    assert.notEqual(reset.version, first.version);
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_managed_limits').get().n, 3);
    const snapshot = join(root, 'snapshot.sqlite');
    await backup(server.db, snapshot);
    const verifier = fileURLToPath(new URL('../' + tenant + '/deploy/' + tenant + '-v2/ops/verify-state.py', import.meta.url));
    execFileSync('python3', ['-IB', '-c', `
import runpy, sqlite3, sys, time
check = runpy.run_path(sys.argv[1])
db = sqlite3.connect(sys.argv[2])
at = int(time.time() * 1000)
check['check_managed_limits'](db, at)
db.execute("UPDATE td_managed_limits SET manual='{}' WHERE revision=2")
try:
    check['check_managed_limits'](db, at)
except check['InvalidState'] as error:
    assert str(error) == 'invalid_managed_limits'
else:
    raise AssertionError('修改历史设置后仍然通过校验')
db.close()
`, verifier, snapshot]);
  });
}
