import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


PUBLISHER = Path(__file__).resolve().parents[1] / "deploy/independent/report_scope.py"


class ReportScopeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.source = root / "inbox.json"
        self.output = root / "accounts.json"
        self.stamp = time.time_ns() // 1_000_000 - 3000
        self.accounts = {"orgalpha": {}, "orgbravo": {"2": [[None, None]]}}

    def submit(self, **fields):
        snapshot = {"version": 1, "generatedAtMs": self.stamp, "accounts": self.accounts}
        snapshot.update(fields)
        self.source.write_text(json.dumps(snapshot), encoding="utf-8")

    def publish(self, status):
        result = subprocess.run([sys.executable, "-ISB", PUBLISHER, "--input", self.source,
                                 "--output", self.output], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertNotIn("Traceback", result.stderr)

    def test_bad_inputs_and_replays_do_not_override_revocations(self):
        self.submit()
        self.publish(0)
        self.submit(generatedAtMs=self.stamp + 1, accounts={"orgalpha": {}, "orgbravo": {}})
        self.publish(0)
        revoked = self.output.read_bytes()
        for timestamp in [self.stamp, self.stamp + 1, self.stamp - 90_000, self.stamp + 100_000,
                          str(self.stamp), self.stamp + 2.0, True, None]:
            with self.subTest(timestamp=timestamp):
                self.submit(generatedAtMs=timestamp)
                self.publish(1)
                self.assertEqual(self.output.read_bytes(), revoked)

    def test_invalid_timestamps_rejected_on_initial_publication(self):
        for timestamp in [self.stamp - 90_000, self.stamp + 100_000]:
            self.submit(generatedAtMs=timestamp)
            self.publish(1)
            self.assertFalse(self.output.exists())

    def test_reject_unexpected_fields_and_duplicate_keys(self):
        for fields in [{"version": True}, {"version": 2}, {"name": "说明"},
                       {"accounts": {"orgalpha": {}}}, {"accounts": dict(self.accounts, extra={})}]:
            self.submit(**fields)
            self.publish(1)
        self.submit()
        self.source.write_text(self.source.read_text().replace('"version": 1', '"version": 2, "version": 1'))
        self.publish(1)
        self.source.write_bytes(b"[" * 2048)
        self.publish(1)
        self.assertFalse(self.output.exists())

    def test_invalid_accounts_and_intervals(self):
        invalid = [
            {"01": [[None, None]]}, {"1" * 21: [[None, None]]}, {"1": []}, {"2": [[None]]},
            {"3": [[None, "2025-02-29"]]}, {"4": [["2025-10-02", "2025-10-02"]]},
            {"5": [[None, "2025-10-03"], ["2025-10-02", None]]},
            {"6": [[None, None], ["2025-10-02", None]]}, {"7": [["2025-10-02", False]]},
        ]
        for accounts in invalid:
            with self.subTest(accounts=accounts):
                self.submit(accounts={"orgalpha": {}, "orgbravo": accounts})
                self.publish(1)
        self.submit(accounts={"orgalpha": {"1": [["2026-01-01", None]]}, "orgbravo": {}})
        self.publish(1)
        self.assertFalse(self.output.exists())

    def test_count_active_accounts_by_day(self):
        accounts = {str(i): [[None, None]] for i in range(1, 1001)}
        accounts["1001"] = [["2026-01-01", None]]
        self.submit(accounts={"orgalpha": {}, "orgbravo": accounts})
        self.publish(1)
        accounts["1"] = [[None, "2026-01-01"]]
        self.submit(accounts={"orgalpha": {}, "orgbravo": accounts})
        self.publish(0)
        self.assertEqual(self.output.read_bytes(), self.source.read_bytes())

    def test_file_safety_size_and_writer_lock(self):
        self.submit()
        target = self.source.rename(self.source.with_suffix(".original"))
        self.source.symlink_to(target)
        self.publish(1)
        self.source.unlink()
        os.mkfifo(self.source)
        self.publish(1)
        self.source.unlink()
        self.submit()
        self.source.chmod(0o666)
        self.publish(1)
        self.source.chmod(0o600)
        directory = os.open(self.output.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX)
            self.publish(1)
        finally:
            os.close(directory)
        self.source.write_bytes(self.source.read_bytes() + b" " * (4 * 1024 * 1024))
        self.publish(1)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
