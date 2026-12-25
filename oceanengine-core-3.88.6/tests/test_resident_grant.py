import json
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "oauth"))
import core

APPS = {tenant: entry["appId"] for tenant, entry in
        json.loads((ROOT / "config/applications.json").read_bytes()).items()}
SERVER = """
from pathlib import Path
import runpy, socket, sys
fd, tenant, app, folder = sys.argv[1:]
serve = runpy.run_path("deploy/independent/resident_grant.py")["serve"]
with socket.socket(fileno=int(fd)) as listener:
    serve(listener, tenant, app, Path(folder))
"""


class ResidentGrant(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.folder = root / ".delivery"
        self.folder.mkdir(mode=0o700)
        self.source = self.folder / "current.json"
        self.endpoint = str(root / "grant.sock")
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(self.listener.close)
        self.listener.bind(self.endpoint)
        self.listener.listen(64)

    def start(self, tenant):
        app = APPS[tenant]
        record = dict(app_id=app, access_token="offline-access-" + tenant,
                      access_token_expires_at=core.r.milliseconds() + 3_600_000)
        core.r.write_json(self.source, record)
        fd = self.listener.fileno()
        process = subprocess.Popen([sys.executable, "-ISB", "-c", SERVER, str(fd), tenant, app, self.folder],
                                   cwd=ROOT, pass_fds=(fd,), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.stop, process)
        self.listener.close()
        return record

    def stop(self, process):
        process.terminate()
        try:
            stdout, stderr = process.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            self.fail("授权服务未按时退出")
        self.assertEqual(process.returncode, -signal.SIGTERM, stderr)
        self.assertEqual((stdout, stderr), (b"", b""))

    def read(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
            channel.settimeout(5)
            channel.connect(self.endpoint)
            with channel.makefile("rb") as stream:
                raw = stream.read(16385)
        self.assertLessEqual(len(raw), 16384)
        return raw

    def assertProjection(self, expected):
        self.assertEqual(json.loads(self.read(), object_pairs_hook=core.r.unique_keys), expected)

    def test_rotation_withdrawal_and_recovery(self):
        record = self.start("orgbravo")
        self.assertProjection(record)
        rotated = record | {"access_token": "offline-access-rotated"}
        core.r.write_json(self.source, rotated)
        self.assertProjection(rotated)
        core.withdraw(self.folder)
        self.assertEqual(self.read(), b"")
        core.r.write_json(self.source, record)
        self.assertProjection(record)

    def test_invalid_projection_never_returns_previous_grant(self):
        record = self.start("orgalpha")
        self.assertProjection(record)
        now = core.r.milliseconds()
        for change in (dict(app_id=APPS["orgbravo"]), dict(access_token_expires_at=now - 1),
                       dict(access_token_expires_at=now + 25_000), dict(refresh_token="never-deliver")):
            with self.subTest(change=change):
                core.r.write_json(self.source, record | change)
                self.assertEqual(self.read(), b"")
                core.r.write_json(self.source, record)
                self.assertProjection(record)

    def test_private_files_and_directory_rechecked_per_connection(self):
        record = self.start("orgbravo")
        self.assertProjection(record)
        self.folder.chmod(0o755)
        self.assertEqual(self.read(), b"")
        self.folder.chmod(0o700)
        self.source.chmod(0o644)
        self.assertEqual(self.read(), b"")
        self.source.chmod(0o600)
        moved = self.source.rename(self.folder / "other")
        self.source.symlink_to(moved)
        self.assertEqual(self.read(), b"")
        moved.replace(self.source)
        self.assertProjection(record)

    def test_disconnected_client_then_successive_connections(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.connect(self.endpoint)
        record = self.start("orgalpha")
        for _ in range(64):
            self.assertProjection(record)

    def test_gateway_reader_accepts_only_the_current_projection(self):
        record = self.start("orgbravo")
        reader = """import {readProjection} from './api/delivery.mjs';
            try { console.log(JSON.stringify(await readProjection(process.argv[1], process.argv[2]))); }
            catch (error) { console.log(error.status); }"""
        cmd = ["node", "--input-type=module", "-e", reader, self.endpoint, record["app_id"]]
        self.assertEqual(json.loads(subprocess.check_output(cmd, cwd=ROOT, timeout=6)), record)
        core.withdraw(self.folder)
        self.assertEqual(json.loads(subprocess.check_output(cmd, cwd=ROOT, timeout=6)), 503)


if __name__ == "__main__":
    unittest.main()
