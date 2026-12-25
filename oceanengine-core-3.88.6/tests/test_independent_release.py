import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy/independent"))
import verify_delivery as verifier


class IndependentRelease(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.view = self.state / ".delivery" / "current.json"
        self.view.parent.mkdir(mode=0o700)
        self.now = verifier.core.r.milliseconds()
        self.app = json.loads((ROOT / "config/applications.json").read_bytes())["orgalpha"]["appId"]
        self.name = verifier.core.legacy_name("orgalpha", self.app)
        self.principal = "c" * 64
        self.record = dict(app_id=self.app, business="orgalpha", access_token="access-only-001",
                           refresh_token="never-in-delivery-001", access_token_expires_at=self.now+3_600_000,
                           refresh_token_expires_at=self.now+86_400_000)
        self.write = verifier.core.r.write_json
        self.write(self.state / ".checked", dict(checked_ms=self.now, selected=self.name))
        self.write(self.state / self.name, self.record)
        self.write(self.view, verifier.core.projection(self.record, self.now))

    def validate(self):
        return verifier.delivery(self.state, self.app, self.name, self.principal, self.now)

    def test_confirmed_projection_and_replacement(self):
        view, digest = self.validate()
        self.assertEqual(set(view), {"app_id", "access_token", "access_token_expires_at"})
        self.assertEqual(self.validate()[1], digest)
        self.record["access_token"] = "access-only-002"
        self.write(self.state / self.name, self.record)
        with self.assertRaises(ValueError):
            self.validate()
        self.write(self.view, verifier.core.projection(self.record, self.now))
        _, current = self.validate()
        self.assertNotEqual(current, digest)
        self.principal = "a" * 64
        self.assertNotEqual(self.validate()[1], current)

    def test_stale_or_wrong_selection_rejected(self):
        for ts, name in ((self.now+1, self.name), (self.now-verifier.core.MAX_AGE-1, self.name),
                         (self.now, "0"*64+".json")):
            self.write(self.state / ".checked", dict(checked_ms=ts, selected=name))
            with self.assertRaises(ValueError):
                self.validate()

    def test_no_unsettled_or_public_grant(self):
        self.view.chmod(0o644)
        with self.assertRaises(ValueError):
            self.validate()
        self.view.chmod(0o600)
        journal = self.state / ".renewal"
        journal.mkdir(mode=0o700)
        path = journal / ("spent-" + verifier.core.r.fingerprint(self.record["refresh_token"]))
        path.touch(mode=0o600)
        with self.assertRaises(ValueError):
            self.validate()

    def test_shipped_units_and_sources(self):
        for bootstrap in (True, False):
            dest = self.root / ("boot.tar" if bootstrap else "full.tar")
            cmd = [sys.executable, "-ISB", str(ROOT / "deploy/independent/bundle.py"), "--output", str(dest)]
            if bootstrap:
                cmd.append("--bootstrap")
            result = json.loads(subprocess.check_output(cmd, timeout=60))
            self.assertEqual(result["sha256"], hashlib.sha256(dest.read_bytes()).hexdigest())
            with tarfile.open(dest) as tar:
                files = {f.name: tar.extractfile(f).read() for f in tar}
            expected = files.pop("SHA256SUMS").decode()
            self.assertEqual(expected, "".join(hashlib.sha256(v).hexdigest()+"  "+k+"\n" for k,v in sorted(files.items())))
            self.assertNotIn(b"ads-daily", files["deploy/project_grant.py"])
            self.assertIn(b"OnSuccess=oe-auth-verify@%i.service", files["deploy/independent/oe-auth-renew@.service"])
            self.assertIn("deploy/independent/verify_delivery.py", files)
            self.assertEqual("api/library/server.mjs" in files, not bootstrap)
            for name, data in files.items():
                if not name.endswith(".service"):
                    continue
                deps = [line for line in data.splitlines() if not line.startswith(b"InaccessiblePaths=")]
                for line in deps:
                    self.assertNotIn(b"ads-daily", line)
                    self.assertNotIn(b"/opt/ai-ocean-", line)
                    self.assertNotIn(b"/run/oe-delivery-", line)
                if "oe-core-grant-" in name:
                    self.assertIn(b"/.delivery/current.json", data)
                    self.assertNotIn(b"refresh_token", data)


if __name__ == "__main__":
    unittest.main()
