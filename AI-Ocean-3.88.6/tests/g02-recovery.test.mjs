import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {hash} from 'node:crypto';
import {chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';

const command = fileURLToPath(new URL('../tools/recovery.py', import.meta.url));
const openssl = process.env.OPENSSL_3 ?? 'openssl';
const digest = path => hash('sha256', readFileSync(path));
const request = {requestId: '301', step: 1, command: {accountId: '101', projectId: '102', id: '103', layer: 'promotion', enabled: true}};

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 未决写入后崩溃、重启和权限变化仍可隔离只读恢复，旧账本不能覆盖新回执', async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'g02-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
    const {startCenter} = await load('server');
    const api = await load('ocean');
    const spi = await load('spi-protocol');
    const get = api[tenant === 'orgbravo' ? 'createOrgbravoGet' : 'createOrgalphaGet'](
      {socketPath: join(root, 'offline.sock'), appId: spi[tenant + 'AppId']});
    const directory = join(root, 'center');
    const start = () => startCenter({ocean: api.createOcean({get, collectionAccountIds: ['101']}),
      directory, port: 0, devices: [], collectionAccountIds: ['101'],
      intervalMs: 1000, maintenanceEnabled: true, liveSelection: true});
    const fresh = await start();
    const {safetyStore} = await load('safety-store');
    safetyStore({db: fresh.db, now: Date.now});
    await fresh.close();
    const center = await start();
    t.after(() => center.close());
    const db = center.db;
    const {controlStore} = await load('control-store');
    const store = controlStore(db);
    const started = Date.now() - 100;
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'}).format(started);
    db.prepare(`INSERT INTO td_center_account(accountId,addedAt,data) VALUES('703',?,?)`)
      .run(started, JSON.stringify({detailPeaks: {day, at: started}}));
    db.prepare("INSERT INTO td_center_detail_peaks VALUES('703',?,?,?)").run(day, started, '{"903":45}');
    store.reserve('301', 'operator', 'operations:1', {identity: {accountId: '101'}, layers: ['promotion']}, started, started + 5000);
    assert.equal(store.claim('301', 'operations:1', started), true);
    assert.equal(store.send('301', 'operations:1', 0, started, started + 2000), true);
    db.prepare('INSERT INTO td_safety_flight VALUES(?,?,?)').run('301', 'privateValue', started + 5000);
    db.prepare('INSERT INTO td_team_operator VALUES(?,?,?)').run('operator', JSON.stringify({
      deviceId: 'operator', viewIds: ['101'], controlIds: ['101'], managedIds: ['101'], bindings: []}), 1);
    db.prepare('INSERT INTO td_managed_lease VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('lease', 'generation', 'owner', 'operator', '401', '101', '{}', 1, started, started + 8000, started + 5000);
    const path = join(directory, tenant + '-v2.sqlite');
    const ledger = join(root, 'receipts.sqlite3'), obsolete = join(root, 'before.sqlite3');
    const log = openTenantLedger(tenant, ledger);
    log.close();
    chmodSync(ledger, 0o600);
    copyFileSync(ledger, obsolete);
    const first = openTenantLedger(tenant, ledger);
    assert.equal(first.reserve({...request, now: started}).fresh, true);
    first.close();
    const policy = join(root, 'project-policy.json');
    const {releaseVersion, versionDirectory, loadProject} = await load('project-policy');
    let previousPolicyVersion = null;
    function configure(value) {
      const controlAccountIds = value === 'a' ? ['101'] : [];
      const release = {tenant, collectionPaused: false, collectionAccountIds: ['101'], controlAccountIds,
        actions: controlAccountIds.length ? ['disable'] : [], maxBudgetFen: 0, maxBidFen: 0};
      const publication = {actor: 'local', publishedAt: Date.now(), previousPolicyVersion, previewDigest: value.repeat(64)};
      const config = {directory, collectionAccountIds: ['101'], port: 4328,
        devices: [{id: 'desk', tokenHash: digest(command), accountIds: ['101'], controlAccountIds, expiresAt: started + 86400_000}]};
      release.policyVersion = releaseVersion(release, config, publication);
      previousPolicyVersion = release.policyVersion;
      const dir = versionDirectory(policy, release.policyVersion);
      mkdirSync(dir, {recursive: true, mode: 0o700});
      for (const [key, record] of [['publication.json', publication], ['config.json', config]]) {
        writeFileSync(join(dir, key), JSON.stringify(record), {mode: 0o400});
      }
      writeFileSync(policy + '.new', JSON.stringify(release), {mode: 0o400});
      renameSync(policy + '.new', policy);
      assert.equal(loadProject(policy).projectPolicy.current(), true);
    }
    configure('a');
    const saved = join(root, 'snapshot');
    function run(success, action, ...args) {
      const input = action === 'inspect' ? args.pop() : undefined;
      const result = spawnSync('python3', ['-IB', command, action, '--tenant', tenant, ...args],
        {encoding: 'utf8', input, timeout: 45_000});
      assert.equal(result.status, success ? 0 : 1, result.stderr + result.stdout);
      assert.doesNotMatch(result.stderr + result.stdout, /privateValue|operatorId|deviceId|accountId/u);
      return JSON.parse(success ? result.stdout : result.stderr);
    }
    const capture = ['capture', '--center', path, '--ledger', ledger, '--settings', root, '--output', saved,
      '--release-sha256', digest(command)];
    assert.match(run(false, ...capture).error, /仍在使用/u);
    await center.close();
    const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {DatabaseSync} from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA cache_size=1; BEGIN EXCLUSIVE; DELETE FROM td_control_step; DELETE FROM td_control_receipt; DELETE FROM td_team_operator");
      process.kill(process.pid, 'SIGKILL');
    `, path], {encoding: 'utf8'});
    assert.equal(crash.signal, 'SIGKILL', crash.stderr);
    const before = digest(path);
    assert.equal(existsSync(path + '-journal'), true);
    const {manifestSha256} = run(true, ...capture);
    assert.equal(before, digest(path));
    assert.equal(existsSync(path + '-journal'), true);
    run(false, ...capture);
    const second = openTenantLedger(tenant, ledger);
    assert.deepEqual(second.reserve({...request, now: started + 500}), {fresh: false, state: 'pending'});
    assert.equal(second.reserve({...request, requestId: '302', now: started + 510}).fresh, true);
    second.close();
    const latest = digest(ledger);
    configure('b');
    const restore = ['restore', '--source', saved, '--settings', root, '--rto-seconds', '60', '--rpo-seconds', '300',
      '--output', join(root, 'rescue'), '--legacy-view'];
    run(false, ...restore, '--sha256', '0'.repeat(64), '--ledger', ledger);
    assert.match(run(false, ...restore, '--sha256', manifestSha256, '--ledger', obsolete).error, /账本/u);
    const incomplete = join(root, 'evidence-lost.sqlite3');
    copyFileSync(ledger, incomplete);
    const lost = new DatabaseSync(incomplete);
    lost.exec('DROP TABLE control_receipt_delivery');
    lost.close();
    assert.match(run(false, ...restore, '--sha256', manifestSha256, '--ledger', incomplete).error, /送达/u);
    const report = run(true, ...restore, '--sha256', manifestSha256, '--ledger', ledger);
    assert.equal(report.previousReaderCompatible, false);
    assert.equal(report.legacyView.inlineAccounts, 1);
    assert.equal(report.legacyView.previousReaderCompatible, true);
    assert.equal(report.legacyView.writesEnabled, false);
    const legacy = new DatabaseSync(join(root, 'rescue/legacy', tenant + '-v2.sqlite'), {readOnly: true});
    try {
      const peaks = legacy.prepare("SELECT data FROM td_center_account WHERE accountId='703'").get();
      assert.deepEqual(JSON.parse(peaks.data).detailPeaks, {day, at: started, amounts: {'903': 45}});
      assert.equal(legacy.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='pending'").get().n, 1);
    } finally { legacy.close(); }
    assert.equal(report.writesEnabled, false);
    assert.equal(report.autoRetry, false);
    assert.equal(report.settingsChanged, true);
    assert.equal(report.flightsAtCapture, 1);
    assert.equal(report.outstanding.pending, 1);
    assert.equal(report.outstanding.gatewayPending, 2);
    assert.equal(report.outstanding.gatewayOnly, 1);
    assert.equal(report.withinRto && report.withinRpo, true);
    const inspect = ['inspect', '--source', join(root, 'rescue'), '--sha256', report.reportSha256];
    const row = run(true, ...inspect, '301\n');
    assert.equal(row.steps[0].gateway, 'pending');
    assert.equal(row.steps[0].transportRecorded, false);
    assert.equal(row.platformSpend, 'unknown');
    assert.equal(row.autoRetry, false);
    assert.equal(Object.hasOwn(row, 'requestId'), false);
    assert.equal(run(true, ...inspect, '302\n').steps[0].center, null);
    run(false, ...inspect, '303\n');
    run(false, ...inspect, 'privateValue\n');
    assert.equal(before, digest(path));
    assert.equal(latest, digest(ledger));
    const restored = join(root, 'rescue/readonly', tenant + '-v2.sqlite');
    assert.equal(statSync(restored).mode & 0o777, 0o400);
    const read = new DatabaseSync(restored, {readOnly: true});
    try {
      assert.throws(() => read.exec('DELETE FROM td_team_operator'), /readonly/u);
      assert.equal(read.prepare('SELECT leaseUntil FROM td_managed_lease').get().leaseUntil, null);
      assert.equal(read.prepare('SELECT state FROM td_control_receipt').get().state, 'pending');
      assert.equal(JSON.parse(read.prepare('SELECT policy FROM td_team_operator').get().policy).suspended, true);
    } finally { read.close(); }
    const cert = join(root, 'recipient.pem'), key = join(root, 'recipient.key');
    const pair = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
      '-subj', '/CN=LocalRestore', '-config', '/dev/null', '-keyout', key, '-out', cert], {encoding: 'utf8'});
    assert.equal(pair.status, 0, pair.stderr);
    const archive = join(root, 'snapshot.cms');
    const receipt = run(true, 'archive', '--openssl', openssl, '--certificate', cert, '--certificate-sha256', digest(cert),
      '--source', saved, '--sha256', manifestSha256, '--retention-days', '7', '--output', archive);
    assert.equal(receipt.offsiteConfirmed, false);
    assert.equal(receipt.receiptSha256, digest(archive + '.receipt.json'));
    assert.equal(receipt.retainUntil - receipt.archivedAt, 7 * 86400_000);
    assert.equal(receipt.independentDevice, false);
    const unseal = ['unseal', '--openssl', openssl, '--certificate', cert, '--key', key, '--source', archive,
      '--manifest-sha256', manifestSha256];
    run(true, ...unseal, '--sha256', receipt.archiveSha256, '--output', join(root, 'vault'));
    assert.equal(digest(join(root, 'vault/center.sqlite')), digest(join(saved, 'center.sqlite')));
    const recovered = run(true, 'restore', '--source', join(root, 'vault'), '--sha256', manifestSha256, '--ledger', ledger,
      '--output', join(root, 'vault-rescue'), '--settings', root, '--rto-seconds', '60', '--rpo-seconds', '300');
    assert.deepEqual(recovered.outstanding, report.outstanding);
    assert.equal(recovered.writesEnabled, false);
    assert.equal(recovered.settingsChanged, true);
    assert.equal(recovered.gatewaySha256, report.gatewaySha256);
    const bytes = readFileSync(archive);
    bytes[Math.floor(bytes.length / 2)] ^= 1;
    writeFileSync(archive, bytes);
    run(false, ...unseal, '--sha256', digest(archive), '--output', join(root, 'corrupt'));
    assert.equal(existsSync(join(root, 'corrupt')), false);
    t.diagnostic(JSON.stringify({tenant, recoveryMs: report.recoveryMs, ageMs: report.snapshotAgeMs, outstanding: report.outstanding}));
  });
}
