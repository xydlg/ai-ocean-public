from datetime import datetime, timezone
import json
import os
from pathlib import Path
import pwd
import secrets
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "oauth"))
import activate
import core
from core import r

APPS = json.loads((ROOT / "config/applications.json").read_bytes())


def name():
    return secrets.token_hex(32) + ".json"


class CallbackActivation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.account = pwd.getpwuid(os.geteuid())
        self.tenant = "orgalpha"
        self.app = APPS[self.tenant]["appId"]
        self.state = root / "oe-auth-orgalpha"
        self.pending = self.state / ".pending"
        self.config = root / self.tenant
        for path in (self.config, self.state, self.pending):
            path.mkdir(mode=0o700)
        self.old, self.new, self.pin = name(), name(), secrets.token_hex(32)
        self.selected = self.config / "selected.env"
        (self.config / "app.env").write_text(f"OE_APP_ID={self.app}\nOE_TENANT={self.tenant}\n")
        self.selected.touch(mode=0o600)
        self.selected.write_text(activate.selection(self.old, self.pin, self.pin))
        now = r.milliseconds()
        self.record = dict(business=self.tenant, app_id=self.app, source="browser_state_verified",
                           received_at=datetime.now(timezone.utc).isoformat(),
                           access_token=secrets.token_hex(20), refresh_token=secrets.token_hex(20),
                           access_token_expires_at=now + 24 * r.HOUR, refresh_token_expires_at=now + 96 * r.HOUR)
        self.before = self.record | dict(access_token=secrets.token_hex(20), refresh_token=secrets.token_hex(20))
        r.write_json(self.state / self.old, self.before)
        r.write_json(self.pending / self.new, self.record)
        self.args = self.config, self.state, self.account, self.tenant
        self.initial = activate.configuration(self.config, self.tenant)

    def run_core(self, action):
        env = dict(activate.environment(self.selected), OE_TENANT=self.tenant,
                   OE_APP_ID=self.app, STATE_DIRECTORY=str(self.state))
        return subprocess.run([sys.executable, "-ISB", str(ROOT / "oauth/core.py"), self.tenant, action],
                              env=env, timeout=4, capture_output=True, text=True)

    def test_isolated_pending_and_locked_promotion(self):
        records = activate.inventory(*self.args)
        self.assertEqual(records["current"], self.old)
        self.assertTrue(records["pending"][0]["valid"])
        for value in (self.record["access_token"], self.record["refresh_token"], self.pin):
            self.assertNotIn(value, json.dumps(records))
        self.assertFalse((self.state / self.new).exists())
        with activate.state_lock(self.state, self.account, readonly=False):
            result = self.run_core("renew")
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stderr.strip(), "busy")
            grant = activate.candidate(self.state, self.tenant, self.app, self.new)
            activate.publish_verified(*self.args, self.new, self.initial, grant, self.pin)
        self.assertEqual(self.selected.stat().st_mode & 0o777, 0o600)
        self.assertTrue(activate.configuration(self.config, self.tenant) == (self.app, self.new, self.pin))
        self.assertFalse((self.pending / self.new).exists())
        self.assertTrue(r.private_json(self.state / self.new) == self.record)
        self.assertTrue(r.private_json(self.state / self.old) == self.before)
        self.assertFalse((self.state / ".delivery").exists())
        self.assertEqual(self.run_core("inspect").returncode, 0)

    def test_live_lock_and_stale_selection(self):
        with core.locked(self.state, readonly=False), self.assertRaises(BlockingIOError):
            activate.activate(*self.args, self.new, self.old)
        with self.assertRaises(ValueError):
            activate.activate(*self.args, self.new, name())
        self.assertTrue(activate.configuration(self.config, self.tenant) == self.initial)
        self.assertFalse((self.state / self.new).exists())

    def test_reject_tampered_authority_and_cross_company(self):
        with activate.state_lock(self.state, self.account, readonly=False), self.assertRaises(ValueError):
            activate.publish_verified(*self.args, self.new, self.initial, self.record, secrets.token_hex(32))
        self.assertFalse((self.state / self.new).exists())
        for changes in (dict(business="orgbravo"), dict(app_id=APPS["orgbravo"]["appId"]),
                        dict(source="platform_callback"), dict(access_token_expires_at=1),
                        dict(refresh_token_expires_at=None), dict(tenant=self.tenant)):
            with self.subTest(fields=list(changes)), self.assertRaises(ValueError):
                r.write_json(self.pending / self.new, self.record | changes)
                activate.candidate(self.state, self.tenant, self.app, self.new)
        self.selected.write_text("OE_SELECTED_GRANT=" + self.old + "\n")
        with self.assertRaises(ValueError):
            activate.configuration(self.config, self.tenant)

    def test_no_overwrite_or_stale_journal(self):
        with activate.state_lock(self.state, self.account, readonly=False):
            with self.assertRaises(ValueError):
                activate.stage(self.state, self.app, self.new, self.before)
            r.write_json(self.state / self.new, self.before)
            with self.assertRaises(ValueError):
                activate.stage(self.state, self.app, self.new, self.record)
            self.assertTrue(r.private_json(self.state / self.new) == self.before)
            journal = self.state / ".renewal"
            journal.mkdir(mode=0o700)
            (journal / ("spent-" + r.fingerprint(self.record["refresh_token"]))).touch(mode=0o600)
            with self.assertRaises(ValueError):
                activate.candidate(self.state, self.tenant, self.app, self.new)
            self.selected.write_text(activate.selection(name(), self.pin, self.pin))
            latest = self.selected.read_bytes()
            with self.assertRaises(ValueError):
                activate.commit(self.config, self.tenant, self.initial,
                                activate.selection(self.new, self.pin, self.pin))
            self.assertTrue(self.selected.read_bytes() == latest)

    def test_pending_symlink_is_rejected(self):
        target = self.pending / self.new
        target.unlink()
        target.symlink_to(self.state / self.old)
        with self.assertRaises(OSError):
            activate.candidate(self.state, self.tenant, self.app, self.new)
        self.assertFalse(activate.inventory(*self.args)["pending"][0]["valid"])


if __name__ == "__main__":
    unittest.main()
