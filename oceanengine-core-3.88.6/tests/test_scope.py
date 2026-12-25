import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


PUBLISHER = Path(__file__).resolve().parents[1] / "deploy" / "scope.py"


class ScopePublicationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.orgalpha = root / "orgalpha-accounts.json"
        self.orgbravo = root / "orgbravo-accounts.json"
        self.exclusions = root / "orgalpha-accounts.exclusions.json"
        self.database = root / "reports.sqlite3"
        self.output = root / "accounts.json"
        self.orgalpha.write_text('[{"id":"1","name":"甲"},{"id":"2","name":"乙"}]', encoding="utf-8")
        self.orgbravo.write_text('[{"id":"3","name":"丙"}]', encoding="utf-8")
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        self.assertEqual(self.db.execute("PRAGMA journal_mode=WAL").fetchone(), ("wal",))
        self.db.execute("PRAGMA wal_autocheckpoint=0")
        self.db.execute("""CREATE TABLE orgbravo_roster_changes (
            version INTEGER PRIMARY KEY, effective_from TEXT, account_id TEXT, name TEXT)""")

    def publish(self, expected_status=0):
        result = subprocess.run(
            [sys.executable, "-ISB", PUBLISHER, "--orgalpha-accounts", self.orgalpha,
             "--orgbravo-accounts", self.orgbravo, "--db", self.database, "--output", self.output],
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, expected_status, result.stderr)
        if not expected_status:
            return json.loads(self.output.read_text(encoding="utf-8"))["accounts"]

    def test_optional_exclusions_and_exclusive_end(self):
        self.assertEqual(self.publish()["orgalpha"], {"1": [[None, None]], "2": [[None, None]]})
        self.exclusions.write_text(
            '[{"id":"1","effectiveFrom":"2028-02-29"},{"id":"9","effectiveFrom":"2026-02-01"}]',
            encoding="utf-8-sig",
        )
        self.assertEqual(self.publish(), {
            "orgalpha": {"1": [[None, "2028-02-29"]], "2": [[None, None]]},
            "orgbravo": {"3": [[None, None]]},
        })

    def test_invalid_exclusions(self):
        entry = {"id": "1", "effectiveFrom": "2026-12-01"}
        invalid = [
            {}, [entry, entry], [{"id": "1"}], [dict(entry, name="甲")], [dict(entry, id=1)],
            [dict(entry, id="01")], [dict(entry, effectiveFrom=None)],
            [dict(entry, effectiveFrom="2026-02-29")], [dict(entry, effectiveFrom="20261201")],
            [dict(entry, id=str(i)) for i in range(1, 1002)],
        ]
        for entries in invalid:
            with self.subTest(entries=str(entries)[:100]):
                self.exclusions.write_text(json.dumps(entries), encoding="utf-8")
                self.publish(expected_status=1)
        self.exclusions.write_bytes(b"[]" + b" " * (256 * 1024))
        self.publish(expected_status=1)

    def test_failed_exclusions_preserve_only_uncontested_orgbravo_accounts(self):
        self.orgbravo.write_text('[{"id":"1"},{"id":"3"}]', encoding="utf-8")
        self.publish()
        self.exclusions.write_text("[", encoding="utf-8")
        self.publish(expected_status=1)
        accounts = json.loads(self.output.read_text(encoding="utf-8"))["accounts"]
        self.assertEqual(accounts, {"orgalpha": {}, "orgbravo": {"3": [[None, None]]}})
        self.exclusions.write_text("[]", encoding="utf-8")
        self.assertEqual(set(self.publish()["orgalpha"]), {"1", "2"})

    def test_wal_snapshot_tracks_commits_and_last_same_day_revision(self):
        insert = "INSERT INTO orgbravo_roster_changes VALUES (?,?,?,?)"
        self.db.executemany(insert, [
            (1, "2026-07-02", "3", None),
            (2, "2026-07-02", "3", "更名"),
            (3, "2026-07-03", "3", None),
            (4, "2026-07-05", "3", "恢复"),
            (5, "2026-07-02", "4", "新增"),
            (6, "2026-07-02", "4", None),
        ])
        self.db.commit()
        self.assertGreater(Path(f"{self.database}-wal").stat().st_size, 0)
        self.db.execute(insert, (7, "2026-07-06", "3", None))
        self.assertEqual(self.publish()["orgbravo"], {"3": [[None, "2026-07-03"], ["2026-07-05", None]]})
        self.db.commit()
        self.assertEqual(self.publish()["orgbravo"], {"3": [[None, "2026-07-03"], ["2026-07-05", "2026-07-06"]]})

    def test_invalid_change_does_not_refresh_snapshot(self):
        self.publish()
        before = self.output.read_bytes()
        self.db.execute("INSERT INTO orgbravo_roster_changes VALUES (1, '2026-02-29', '3', NULL)")
        self.db.commit()
        self.publish(expected_status=1)
        self.assertEqual(self.output.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
