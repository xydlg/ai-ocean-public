import fcntl
import hashlib
import json
import os
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path

OPS = Path(__file__).resolve().parents[1] / "ops"
OPENSSL = Path(shutil.which("openssl")).resolve()
SNAPSHOT = """
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {beijingDay} from './src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from './src/orgbravo/archive.mjs';
import {createActivityStore} from './src/orgbravo/center-activity-store.mjs';
import {roomRows} from './src/orgbravo/center-rooms.mjs';
import {createCenterStore} from './src/orgbravo/center-store.mjs';
import {createKnowledgeCenter} from './src/orgbravo/knowledge-center.mjs';
import {createBackups} from './src/orgbravo/maintenance-backup.mjs';
import {createMaintenance} from './src/orgbravo/maintenance.mjs';
import {createOcean, createOrgbravoGet} from './src/orgbravo/ocean.mjs';
import {createRoster} from './src/orgbravo/roster.mjs';
import {startCenter} from './src/orgbravo/server.mjs';
import {normalizeDevices} from './src/orgbravo/server-config.mjs';
import {orgbravoAppId} from './src/orgbravo/spi-protocol.mjs';
import {createTeam} from './src/orgbravo/team.mjs';

function recordSessions(db, at, includeNote) {
  const now = () => at;
  const accountId = '1', awemeId = 'test01', name = '测试主播';
  const accounts = [{accountId, name: '测试户', awemes: [{awemeId, name}]}];
  createCenterStore(db).directory(accounts, at);
  const names = {[awemeId]: name};
  const roster = createRoster({db, now, orderNames: names, anchorLabels: names});
  const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const team = createTeam({db, now, collection: new Set([accountId]), label: roster.label, requireManagedPolicy: true});
  const knowledge = createKnowledgeCenter({db, now, roster, team, collectingLogs: false});
  const rooms = [8500, 6200].map((spendFen, index) => {
    const endedAt = at - (65 - index * 45) * 60_000;
    return {roomId: String(501 + index), anchorId: '601', awemeId, accountIds: [accountId], status: 'END',
      spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
      startedAt: endedAt - 40 * 60_000, endedAt, observedAt: at, ordersAt: at, partial: false,
      sessionSpendFen: spendFen, orderCount: 10, spendByAccount: [{accountId, at, fen: spendFen}],
      costBasis: {firstAt: endedAt, through: endedAt, spendFen, orderCount: 10, unmatchedSpendFen: 0}};
  });
  const full = {company: 'orgbravo', version: '2.0', accounts, rooms, asOf: at,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at, directory: {accounts: 1, awemes: 1, rooms: 1}}};
  const activity = createActivityStore(db);
  const room = rooms[1], objectId = '917';
  const detail = {partial: false, standard: [], tasks: [], materials: [],
    marketing: [{id: objectId, projectId: '918', awemeId}]};
  activity.remember({...room, endedAt: null, status: 'LIVING'}, accountId, detail, room.startedAt);
  const changedAt = Math.floor(room.startedAt / 1000) * 1000 + 20 * 60_000;
  activity.save(room, accountId, [{at: changedAt, operator: '测试投手', objectType: '单元',
    objectName: '测试广告', objectId, title: '修改', changes: ['修改 预算: 800.00 -> 900.00']}],
    {status: 'ok', through: room.endedAt - 1, reconciled: at, last: at});
  archive.record(full);
  knowledge.record(full);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_knowledge_reviews').get().n, 2);
  assert.ok(db.prepare('SELECT 1 FROM td_knowledge_patterns').get());
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_knowledge_operator').get().n, 2);
  if (!includeNote) return;
  const admin = {id: 'test-admin', tokenHash: 'a'.repeat(64), accountIds: [accountId], expiresAt: at + 60_000};
  team.configure(normalizeDevices([admin], true), [admin.id], full, []);
  const dispatch = request => knowledge.dispatch({grant: team.byId(admin.id), scope: new Set(admin.accountIds),
    allowedIds: admin.accountIds, summary: () => full, ready: true, request});
  const {roomId} = room;
  const [episode] = dispatch({action: 'operatorLessons', view: 'episodes', roomId}).rows;
  const result = dispatch({action: 'operatorReason', roomId, episodeId: episode.id, code: 'scale', updatedAt: 0});
  assert.equal(result.reason.code, 'scale');
}

const directory = process.argv[1];
const get = createOrgbravoGet({socketPath: join(directory, 'unused.sock'), appId: orgbravoAppId});
const collectionAccountIds = ['1', '2'];
const ocean = createOcean({get, collectionAccountIds});
const center = await startCenter({directory, ocean, devices: [], collectionAccountIds, liveSelection: true});
await center.close();
const db = new DatabaseSync(join(directory, 'orgbravo-v2.sqlite'));
try {
  const options = {db, directory, now: Date.now, signal: new AbortController().signal};
  if (!existsSync(join(directory, 'backups'))) {
    await createMaintenance(options).close();
    db.exec('DROP TABLE td_learning_secret');
  }
  const backups = createBackups(options);
  if (['legacy', 'patterns', 'operator'].includes(process.argv[2])) {
    recordSessions(db, Number(process.argv[3]), process.argv[2] === 'operator');
    if (process.argv[2] !== 'operator') db.exec('DROP TABLE td_knowledge_operator_notes; DROP TABLE td_knowledge_operator');
    if (process.argv[2] === 'legacy') db.exec('DROP TABLE td_knowledge_patterns');
  }
  if (process.argv[2] === 'scope') {
    createCenterStore(db).directory(['1', '2'].map(accountId => ({accountId, name: '测试户' + accountId})),
      Number(process.argv[3]));
  }
  const startedAt = Date.now();
  const saving = backups.run(startedAt);
  if (process.argv[2] === 'live') {
    const store = createCenterStore(db);
    const awemeId = 'test01';
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    const at = Date.now();
    assert.ok(at > startedAt);
    store.directory([{accountId: '1', name: '测试户'}], at);
    const [account] = store.accounts();
    account.data.awemes = {at, checkedAt: at, rows: [{awemeId}]};
    const rows = roomRows([{roomId: '501', awemeId, anchorId: '601', startedAt, endedAt: null,
      status: 'LIVING'}], account, at, true);
    account.data.rooms = {at, checkedAt: at, day: beijingDay(at), rows};
    store.save(account, 0);
  }
  await saving;
  assert.equal(backups.status().error, null);
} finally { db.close(); }
"""


class EncryptedBackup(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        app = self.root / "opt/ai-ocean-orgbravo-v2"
        self.state = self.root / "var/lib/ai-ocean-orgbravo-v2"
        self.output = self.root / "var/backups/ai-ocean-orgbravo-v2"
        self.status = self.root / "var/lib/ai-ocean-orgbravo-v2-backup-status"
        self.receipt = self.status / "last-success.json"
        self.node = app / "runtime/v24.24.0/bin/node"
        settings = self.root / "etc/ai-ocean-orgbravo-v2"
        release = "releases/" + hashlib.sha256(SNAPSHOT.encode()).hexdigest()
        for folder in (self.state, self.output, self.status, self.node.parent, settings, app / release, app / "ops"):
            folder.mkdir(mode=0o700, parents=True)
        self.status.chmod(0o755)
        shutil.copy(shutil.which("node"), self.node)
        self.source = app / release / "src"
        for name in ("orgbravo/server-config.mjs", "orgbravo/ocean-data.mjs", "orgbravo/spi-protocol.mjs",
                     "observation/api-daily.mjs"):
            (self.source / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(OPS.parents[2] / "src" / name, self.source / name)
        (app / "current").symlink_to(release)
        for name in ("backup.py", "verify-state.py"):
            shutil.copyfile(OPS / name, app / "ops" / name)
        self.verifier = app / "ops/verify-state.py"
        self.backup = runpy.run_path(str(app / "ops/backup.py"))
        self.key, self.cert = self.root / "private.pem", settings / "backup-recipient.crt"
        subprocess.run([OPENSSL, "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=td-seal-test", "-keyout", self.key, "-out", self.cert],
                       check=True, capture_output=True, timeout=30)
        self.cert.chmod(0o400)
        self.config = settings / "config.json"
        self.config.touch(mode=0o600)
        self.configure([])
        self.snapshot()

    def configure(self, accounts, devices=()):
        settings = {"directory": "/var/lib/ai-ocean-orgbravo-v2", "devices": devices, "port": 14338, "intervalMs": 1000}
        if accounts is not None:
            settings["collectionAccountIds"] = accounts
        self.config.write_text(json.dumps(settings))

    def snapshot(self, *args):
        subprocess.run(["node", "--input-type=module", "-e", SNAPSHOT, self.state, *args],
                       cwd=OPS.parents[2], check=True, timeout=30)

    def seal(self):
        return self.backup["run"](self.root, os.geteuid(), os.geteuid(), OPENSSL)

    def coverage(self, starting=False, now=None):
        read = """import {encryptedBackup} from './health.mjs';
        const [directory, at, now, starting] = process.argv.slice(1);
        console.log(JSON.stringify(await encryptedBackup(directory, process.getuid(), +at, +now, starting === '1')));"""
        at, _, _ = self.backup["latest"](self.state / "backups")
        now = time.time_ns() // 1_000_000 if now is None else now
        result = subprocess.run(["node", "--input-type=module", "-e", read, self.status, str(at), str(now),
                                 str(int(starting))], cwd=OPS, check=True, capture_output=True, timeout=10)
        return json.loads(result.stdout)

    def unseal(self, archive, accounts=0, out=None):
        checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
        result = subprocess.run([sys.executable, "-IB", OPS / "unseal.py", "--archive", archive, "--sha256",
                                 checksum, "--cert", self.cert, "--key", self.key, "--openssl", OPENSSL,
                                 "--expect-accounts", str(accounts), *(["--out", out] if out else [])],
                                check=True, capture_output=True, timeout=30)
        return json.loads(result.stdout)

    def check_blocked(self, error):
        def inventory():
            return {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in self.output.iterdir()}

        before = inventory()
        previous = self.receipt.read_bytes() if self.receipt.exists() else None
        with self.assertRaisesRegex(self.backup["Invalid"], error):
            self.seal()
        self.assertEqual(inventory(), before)
        self.assertEqual(self.receipt.read_bytes() if self.receipt.exists() else None, previous)

    def test_unusable_config_or_untrusted_runtime_never_replaces_good_archives(self):
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        expired = archive.with_name("td-center-v1-1000000000000-" + archive.name.split("-", 4)[4])
        shutil.copy(archive, expired)
        settings = json.loads(self.config.read_text())
        for invalid in ({"port": 0}, {"devices": [{"accountIds": []}]}):
            self.config.write_text(json.dumps({**settings, **invalid}))
            self.check_blocked("invalid_config")
        self.configure([])
        for program in (self.node, self.source / "orgbravo/server-config.mjs", self.source / "orgbravo/ocean-data.mjs"):
            mode = program.stat().st_mode & 0o777
            program.chmod(mode | 0o020)
            self.check_blocked("untrusted_program")
            program.chmod(mode)
        self.assertEqual(self.seal()["pruned"], 1)

    def test_release_lock_and_old_snapshot_prevent_publication(self):
        fd = os.open(self.root / "opt/ai-ocean-orgbravo-v2", os.O_DIRECTORY | os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.seal()
        finally:
            os.close(fd)
        self.assertFalse(self.receipt.exists())
        self.assertEqual(list(self.output.iterdir()), [])
        _, digest, source = self.backup["latest"](self.state / "backups")
        source.rename(source.with_name(f"orgbravo-1000000000000-{digest}.sqlite"))
        self.check_blocked("stale_snapshot")

    def test_bad_expired_archive_is_retained_and_reported_without_blocking_other_cleanup(self):
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        previous = self.receipt.read_bytes()
        valid, damaged, link = [archive.with_name(f"td-center-v1-100000000000{i}-" + archive.name.split("-", 4)[4])
                                for i in range(3)]
        shutil.copy(archive, valid)
        damaged.write_bytes(b"damaged")
        link.symlink_to(archive)
        with self.assertRaisesRegex(self.backup["Invalid"], "archive_digest"):
            self.seal()
        self.assertFalse(valid.exists())
        self.assertEqual(damaged.read_bytes(), b"damaged")
        self.assertTrue(link.is_symlink())
        self.assertTrue(self.unseal(archive)["ok"])
        self.assertEqual(self.receipt.read_bytes(), previous)

    def test_coverage_tracks_verified_publication_rechecks_and_the_next_snapshot(self):
        self.assertEqual(self.coverage(starting=True), {"status": "initializing"})
        self.assertEqual(self.coverage(), {"status": "missing"})
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        first = json.loads(self.receipt.read_bytes())
        self.assertEqual(set(first), {"checkedAt", "publishedAt", "snapshotAt"})
        self.assertEqual(first["publishedAt"], int(archive.name.split("-")[3]))
        self.assertEqual(self.receipt.stat().st_mode & 0o7777, 0o644)
        self.assertEqual(self.coverage(), {"status": "covered", **first})
        self.assertEqual(self.coverage(now=first["checkedAt"] - 1), {"status": "invalid"})
        self.assertEqual(self.coverage(now=first["checkedAt"] + 95 * 60_000)["status"], "stale")
        self.assertFalse(self.seal()["published"])
        second = self.coverage()
        self.assertGreater(second["checkedAt"], first["checkedAt"])
        self.assertEqual(second["publishedAt"], first["publishedAt"])
        self.snapshot()
        self.assertEqual(self.coverage()["status"], "pending")
        self.assertTrue(self.seal()["published"])
        self.assertEqual(self.coverage()["status"], "covered")
        self.receipt.chmod(0o664)
        self.assertEqual(self.coverage(starting=True), {"status": "invalid"})
        self.receipt.chmod(0o644)
        other = self.receipt.rename(self.root / "other.json")
        self.receipt.symlink_to(other)
        self.assertEqual(self.coverage(), {"status": "invalid"})

    def test_manifest_must_match_both_verified_inputs(self):
        snapshot, = (self.state / "backups").glob("*.sqlite")
        manifest = {"snapshotSha256": hashlib.sha256(snapshot.read_bytes()).hexdigest(),
                    "configSha256": hashlib.sha256(self.config.read_bytes()).hexdigest()}
        self.backup["verify"](snapshot, self.config, manifest)
        for field in manifest:
            with self.subTest(field=field), self.assertRaisesRegex(self.backup["Invalid"], "manifest_digest"):
                self.backup["verify"](snapshot, self.config, {**manifest, field: "0" * 64})

    def test_online_room_write_during_learning_key_backup(self):
        self.snapshot("live")
        self.configure(["1"])
        snapshots = sorted((self.state / "backups").glob("*.sqlite"))
        self.assertEqual(len(snapshots), 2)
        result = subprocess.run([sys.executable, "-IB", self.verifier, "--snapshot", snapshots[-1],
                                 "--config", self.config], capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout)
        report = json.loads(result.stdout)
        self.assertEqual(report["rooms"]["recentLiveOrPaused"], 1)
        self.assertLessEqual(report["rooms"]["lastObservationAt"], report["snapshotAt"])
        self.assertEqual(report["backups"]["latestAt"], int(snapshots[0].name.split("-")[1]))
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        restored = self.root / "restored"
        self.assertTrue(self.unseal(archive, 1, restored)["learningKey"])
        self.assertEqual((restored / snapshots[-1].name).read_bytes(), snapshots[-1].read_bytes())
        self.assertEqual((restored / "config.json").read_bytes(), self.config.read_bytes())

    def test_encrypted_upgrade_preserves_sessions_and_rejects_damaged_knowledge(self):
        def recover(archive, name):
            extracted, restored = self.root / (name + "-files"), self.root / name
            report = self.unseal(archive, 1, extracted)
            self.assertTrue(report["ok"] and report["published"] and report["learningKey"])
            self.assertEqual(report["confirmed"], 2)
            snapshot, = extracted.glob("*.sqlite")
            subprocess.run(["node", "scripts/orgbravo-restore.mjs", "--backup", snapshot, "--directory", restored],
                           cwd=OPS.parents[2], check=True, capture_output=True, timeout=30)
            check = subprocess.run([sys.executable, "-IB", self.verifier, "--directory", restored,
                                    "--config", extracted / "config.json", "--expect-accounts", "1"],
                                   check=True, capture_output=True, timeout=30)
            tables = json.loads(check.stdout)["tables"]
            self.assertEqual(tables["td_knowledge_reviews"], 2)
            with closing(sqlite3.connect((restored / "orgbravo-v2.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
                key = db.execute("SELECT secret FROM td_learning_secret WHERE id=1").fetchone()[0]
                reviews = db.execute("SELECT * FROM td_knowledge_reviews ORDER BY roomId").fetchall()
                knowledge = {name: db.execute(f"SELECT * FROM {name} ORDER BY id").fetchall()
                             for name in ("td_knowledge_patterns", "td_knowledge_operator", "td_knowledge_operator_notes")
                             if name in tables}
            return hashlib.sha256(key).digest(), reviews, knowledge

        at = str(time.time_ns() // 1_000_000)
        self.configure(["1"])
        self.snapshot("legacy", at)
        self.assertTrue(self.seal()["published"])
        previous, = self.output.iterdir()
        key, reviews, missing = recover(previous, "legacy")
        self.assertEqual(missing, {})
        self.snapshot("patterns", at)
        _, _, source = self.backup["latest"](self.state / "backups")
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as db:
            original = db.execute("SELECT * FROM td_knowledge_patterns ORDER BY id").fetchall()
        self.assertIn("adjacentCost", [json.loads(row[2])["kind"] for row in original])
        self.assertTrue(self.seal()["published"])
        intermediate, = set(self.output.iterdir()) - {previous}
        patterns = {"td_knowledge_patterns": original}
        self.assertEqual(recover(intermediate, "patterns"), (key, reviews, patterns))

        self.snapshot("operator", at)
        stamp, _, source = self.backup["latest"](self.state / "backups")
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as db:
            operators = db.execute("SELECT * FROM td_knowledge_operator ORDER BY id").fetchall()
            notes = db.execute("SELECT * FROM td_knowledge_operator_notes ORDER BY id").fetchall()
        sessions = [json.loads(row[2]) for row in operators]
        episodes = {row["roomId"]: row["episodes"] for row in sessions}
        self.assertEqual(episodes["501"], [])
        episode, = episodes["502"]
        change, = episode["changes"]
        self.assertEqual((change["action"], change["previous"], change["next"]), ("budget", 80000, 90000))
        note, = notes
        self.assertEqual(json.loads(note[2]), {"id": episode["id"], "roomId": "502", "code": "scale"})
        self.assertTrue(self.seal()["published"])
        archive, = set(self.output.iterdir()) - {previous, intermediate}
        knowledge = {**patterns, "td_knowledge_operator": operators, "td_knowledge_operator_notes": notes}
        self.assertEqual(recover(archive, "upgraded"), (key, reviews, knowledge))

        intact = source.read_bytes()
        for table, rows in knowledge.items():
            with self.subTest(table=table):
                with closing(sqlite3.connect(source)) as db, db:
                    db.execute(f"UPDATE {table} SET payload=? WHERE id=?", ("{}", rows[0][0]))
                changed = hashlib.sha256(source.read_bytes()).hexdigest()
                damaged = source.rename(source.with_name(f"orgbravo-{stamp}-{changed}.sqlite"))
                self.check_blocked("snapshot_verification")
                damaged.unlink()
                source.write_bytes(intact)
        self.assertEqual(recover(archive, "protected"), (key, reviews, knowledge))
        self.assertEqual(recover(intermediate, "previous"), (key, reviews, patterns))
        self.assertEqual(recover(previous, "oldest"), (key, reviews, {}))

    def test_device_scope_uses_directory_verification_time_even_after_expiry(self):
        verified_at = time.time_ns() // 1_000_000
        self.snapshot("scope", str(verified_at))
        snapshot_at, _, _ = self.backup["latest"](self.state / "backups")
        self.assertLess(verified_at + 1, snapshot_at)
        self.assertLess(snapshot_at + 1, time.time_ns() // 1_000_000)
        devices = [
            {"id": "first", "tokenHash": "a" * 64, "accountIds": ["1"], "expiresAt": verified_at + 1},
            {"id": "second", "tokenHash": "b" * 64, "accountIds": ["2"], "expiresAt": snapshot_at + 1},
            {"id": "expired", "tokenHash": "c" * 64, "accountIds": ["1", "3"], "expiresAt": verified_at},
        ]
        self.configure(None, devices)
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        report = self.unseal(archive, 2)
        self.assertEqual(report["devices"], 3)
        self.assertEqual(report["accounts"], 2)
        check = [sys.executable, "-IB", self.verifier, "--directory", self.state, "--config", self.config]
        result = subprocess.run([*check, "--expect-accounts", "2"], capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(json.loads(result.stdout)["directoryVerifiedAt"], verified_at)
        result = subprocess.run([*check, "--expect-accounts", "3"], capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(json.loads(result.stdout)["error"], "account_scope_mismatch")
        self.configure(None, devices[1:])
        self.check_blocked("snapshot_verification")
        self.configure(None, [*devices[:2], {**devices[2], "expiresAt": verified_at + 1}])
        self.check_blocked("snapshot_verification")
        self.configure([], devices)
        self.check_blocked("snapshot_verification")
        self.configure(["1", "2"], devices[2:])
        self.assertTrue(self.seal()["published"])

    def test_scope_mismatch_before_and_after_first_learning_key(self):
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        self.assertFalse(self.unseal(archive)["learningKey"])
        expired = archive.rename(archive.with_name("td-center-v1-1000000000000-" + archive.name.split("-", 4)[4]))
        self.configure(["1"])
        self.check_blocked("snapshot_verification")
        self.snapshot()
        self.assertEqual(len(list((self.state / "backups").glob("*.sqlite"))), 2)
        self.check_blocked("snapshot_verification")
        self.configure([])
        self.assertEqual(self.seal(), {"ok": True, "published": True, "retained": 1, "pruned": 1})
        self.assertFalse(expired.exists())
        archive, = self.output.iterdir()
        self.assertTrue(self.unseal(archive)["learningKey"])

    def test_unchanged_archive_still_requires_verification_before_pruning(self):
        self.assertTrue(self.seal()["published"])
        archive, = self.output.iterdir()
        expired = archive.with_name("td-center-v1-1000000000000-" + archive.name.split("-", 4)[4])
        shutil.copy(archive, expired)
        self.verifier.chmod(0o666)
        self.check_blocked("untrusted_program")
        self.verifier.chmod(0o600)
        self.assertEqual(self.seal(), {"ok": True, "published": False, "retained": 1, "pruned": 1})
        self.assertEqual(list(self.output.iterdir()), [archive])


if __name__ == "__main__":
    unittest.main()
