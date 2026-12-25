"""Exercise the service preflight with temporary directories and mock credentials."""

import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest


PREPARE = Path(__file__).with_name("prepare.py").resolve()


class PrepareTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.credentials = self.root / "credentials"
        self.runtime = self.root / "runtime"
        self.credentials.mkdir(mode=0o700)
        self.runtime.mkdir(mode=0o700)
        self.query = self.credentials / "query-token"
        self.orders = self.credentials / "order-token"
        self.query.write_bytes(b"q" * 32 + b"\r\n")
        self.orders.write_bytes(b"synthetic-token\n")

    def run_preflight(self, **env):
        return subprocess.run([sys.executable, "-ISB", PREPARE], cwd=self.root, env={
            "CREDENTIALS_DIRECTORY": str(self.credentials),
            "RUNTIME_DIRECTORY": str(self.runtime),
            **env,
        }, capture_output=True, timeout=5)

    def test_writes_owned_private_regular_files_and_replaces_them_on_restart(self):
        self.orders.write_bytes(b"o" * 4096 + b"\r\n")
        self.query.write_bytes(b"q" * 512)
        result = self.run_preflight()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        report, order = self.runtime / "report.env", self.runtime / "orgbravo-orders.token"
        self.assertEqual(report.read_bytes(),
                         b"ORGALPHA_REPORT_BASE_URL=https://center.example.invalid/bridge/public/api/oceanengine/v2\n"
                         b"ORGALPHA_REPORT_TOKEN=" + b"q" * 512 + b"\n")
        self.assertEqual(order.read_bytes(), b"o" * 4096 + b"\n")
        previous = order.stat()
        self.orders.write_bytes(b"s")
        self.assertEqual(self.run_preflight().returncode, 0)
        self.assertEqual(order.read_bytes(), b"s\n")
        self.assertNotEqual(previous.st_ino, order.stat().st_ino)
        self.assertEqual(set(self.runtime.iterdir()), {report, order})
        for entry in (report, order):
            info = entry.lstat()
            self.assertTrue(stat.S_ISREG(info.st_mode))
            self.assertEqual((stat.S_IMODE(info.st_mode), info.st_uid, info.st_nlink), (0o400, os.getuid(), 1))

    def test_unsafe_credentials_fail_before_either_output_and_keep_values_private(self):
        for source, value in (
            (self.query, b"q" * 31),
            (self.query, b"q" * 513 + b"\n"),
            (self.orders, b""),
            (self.orders, b"o" * 4097 + b"\r\n"),
            (self.orders, b"private marker with spaces"),
            (self.orders, b"private-marker\nsecond-line"),
            (self.orders, b"private-marker\r"),
        ):
            with self.subTest(credential=source.name, length=len(value)):
                original = source.read_bytes()
                try:
                    source.write_bytes(value)
                    result = self.run_preflight()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"Invalid systemd credential: {source.name}".encode(), result.stderr)
                    self.assertNotIn(b"private", result.stderr)
                    self.assertEqual(list(self.runtime.iterdir()), [])
                finally:
                    source.write_bytes(original)

    def test_missing_symlink_and_fifo_credentials_fail(self):
        self.orders.unlink()
        self.assertIn(b"Systemd credential unavailable: order-token", self.run_preflight().stderr)
        self.orders.symlink_to(self.query)
        self.assertIn(b"Systemd credential unavailable: order-token", self.run_preflight().stderr)
        self.orders.unlink()
        os.mkfifo(self.orders)
        self.assertIn(b"Invalid systemd credential: order-token", self.run_preflight().stderr)
        self.assertEqual(list(self.runtime.iterdir()), [])

    def test_rejects_nonprivate_symlinked_and_relative_runtime_directories(self):
        self.runtime.chmod(0o755)
        result = self.run_preflight()
        self.assertIn(b"have mode 0700", result.stderr)
        self.runtime.chmod(0o700)
        redirect = self.root / "redirect"
        redirect.symlink_to(self.runtime, target_is_directory=True)
        self.assertIn(b"have mode 0700", self.run_preflight(RUNTIME_DIRECTORY=str(redirect)).stderr)
        self.assertIn(b"absolute paths", self.run_preflight(RUNTIME_DIRECTORY="runtime").stderr)
        self.assertEqual(list(self.runtime.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
