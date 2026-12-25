import argparse
from datetime import datetime, timezone
import json
import os
import secrets
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy"))
import grant_identity
import health
import core
import refresh

APPS = {tenant: entry["appId"] for tenant, entry in json.loads(
    (ROOT / "config/applications.json").read_bytes()).items()}
OLD_ORGBRAVO = "9000000000000199"


def private_text(path, data):
    path.touch(mode=0o600)
    path.write_text(data)


class Renewal(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.now = refresh.milliseconds()
        self.issued = (self.now // 1000 - 30) * 1000
        self.config = self.root / "config"
        self.config.mkdir(mode=0o700)
        self.credentials = self.root / "input"
        self.credentials.mkdir(mode=0o700)
        private_text(self.credentials / "secret", "offline-test-only")
        self.source = self.credentials / "legacy"

    def test_live_renewal_window(self):
        self.setup_tenant("orgbravo")
        record = core.legacy_grant(self.tenant, self.app, self.old, self.now)
        threshold = record["access_token_expires_at"] - 8 * refresh.HOUR
        self.assertEqual(refresh.eligible_at(record, self.now), threshold)
        urgent = dict(record, refresh_token_expires_at=self.now + 49 * refresh.HOUR)
        self.assertEqual(refresh.eligible_at(urgent, self.now), self.now + refresh.HOUR)

    def setup_tenant(self, tenant):
        self.tenant, self.app = tenant, APPS[tenant]
        self.name = core.legacy_name(tenant, self.app)
        self.state = self.root / ("oceanengine-" + tenant)
        self.state.mkdir(mode=0o700)
        self.path = self.state / self.name
        self.rollback = self.state / (".rollback-" + tenant)
        self.delivery = self.state / ".delivery/current.json"
        self.cfg = self.config / tenant
        self.cfg.mkdir(mode=0o700)
        self.principal = secrets.token_hex(32)
        self.env = dict(OE_VERIFIED_GRANT=self.name, OE_AUTHORIZED_PRINCIPAL=self.principal,
                        OE_TENANT=tenant, OE_APP_ID=self.app, OE_SELECTED_GRANT=self.name,
                        STATE_DIRECTORY=str(self.state), CREDENTIALS_DIRECTORY=str(self.credentials))
        self.old = dict(business=tenant, _app_id=int(self.app),
                        _saved_at=datetime.fromtimestamp(self.issued // 1000, timezone.utc).isoformat(),
                        access_token="offline-access-" + tenant, refresh_token="offline-refresh-" + tenant,
                        expires_in=86400, refresh_token_expires_in=604800)
        if tenant == "orgalpha":
            self.old["access_token_expires_at"] = self.issued + 86400999
        refresh.write_json(self.source, self.old)

    def cli(self, *args, code=0):
        process = subprocess.run([sys.executable, "-ISB", ROOT / "oauth/core.py", self.tenant, *args],
                                 cwd=self.root, capture_output=True, text=True, env=self.env, timeout=5)
        self.assertEqual(process.returncode, code, process.stderr)
        self.assertNotIn("offline-", process.stdout + process.stderr)
        return process.stdout.strip()

    def confirm_pending(self):
        self.assertFalse(self.delivery.exists())
        self.cli("status", code=1)
        with core.locked(self.state, readonly=False):
            grant = core.selected_grant(self.state, self.name, self.app)
            args = self.state, self.name, self.app, self.principal, grant
            self.assertEqual(core.pending_identity(*args)["state"], "pending")
            with self.assertRaises(ValueError):
                core.confirm_identity(*args, secrets.token_hex(32), refresh.milliseconds())
            self.assertFalse(self.delivery.exists())
            self.assertEqual(core.pending_identity(*args)["state"], "pending")
            core.confirm_identity(*args, self.principal, refresh.milliseconds())
        self.assertIn("fresh=1", self.cli("renew"))

    def setup_health(self, app):
        private_text(self.cfg / "app.env",
                     f"OE_TENANT={self.tenant}\nOE_APP_ID={app}\nOE_SELECTED_GRANT={self.name}\n"
                     f"OE_VERIFIED_GRANT={self.name}\nOE_AUTHORIZED_PRINCIPAL={self.principal}\n")
        private_text(self.cfg / "owns-renewal", "single owner\n")
        result = {"issues": []}
        health.credentials(result, self.tenant, refresh.milliseconds(), self.config, self.root, os.geteuid())
        return result

    def test_import_delivery_and_handback(self):
        for tenant in APPS:
            with self.subTest(tenant=tenant):
                self.setup_tenant(tenant)
                self.assertEqual(self.cli("legacy-name"), self.name)
                self.assertEqual(self.cli("import-legacy", self.source), "imported_inactive")
                self.assertFalse(self.delivery.exists())
                self.cli("import-legacy", self.source, code=1)
                self.assertFalse(json.loads(self.cli("inspect"))["due"])
                grant = refresh.private_json(self.path)
                self.assertEqual(grant["access_token_expires_at"], self.issued + 86400000)
                self.assertEqual(grant["refresh_token_expires_at"], self.issued + 604800000)
                with core.locked(self.state, readonly=False):
                    self.cli("renew", code=2)
                pending = self.cli("renew")
                self.assertIn("verification_required=1", pending)
                self.assertIn("verification_pending=1", pending)
                self.confirm_pending()
                self.assertEqual(json.loads(self.cli("status"))["status"], "ok")
                delivered = refresh.private_json(self.delivery)
                self.assertEqual(set(delivered), {"app_id", "access_token", "access_token_expires_at"})
                self.assertEqual(delivered, core.projection(grant, self.now))
                self.assertEqual(self.setup_health(self.app)["issues"], [])
                self.cli("export-legacy", self.state / ".rollback-other", code=1)
                self.cli("export-legacy", self.rollback)
                self.cli("export-legacy", self.rollback, code=1)
                handback = refresh.private_json(self.rollback)
                self.assertEqual(set(handback), set(self.old))
                restored = core.legacy_grant(tenant, self.app, handback, refresh.milliseconds())
                for key, _ in core.LIFETIMES:
                    self.assertEqual(restored[key], grant[key])
                    self.assertLessEqual(restored[key + "_expires_at"], grant[key + "_expires_at"])

    def test_reject_mixed_or_stale_sources(self):
        self.setup_tenant("orgalpha")
        deadline = self.issued + 86400000
        for bad in ({"business": None}, {"business": "orgbravo"}, {"_app_id": APPS["orgbravo"]},
                    {"_app_id": OLD_ORGBRAVO}, {"tenant": self.tenant}, {"gateway_token": "invalid"},
                    {"expires_in": "86400"}, {"refresh_token_expires_in": True},
                    {"refresh_token_expires_in": 1}, {"refresh_token_expires_at": deadline},
                    {"access_token_expires_at": None}, {"access_token_expires_at": deadline - 1},
                    {"access_token_expires_at": deadline + 1000}, {"_saved_at": "2026-01-01T00:00:00"},
                    {"_saved_at": "2099-01-01T00:00:00Z"}, {"access_token": "bad value"}):
            with self.subTest(fields=tuple(bad)), self.assertRaises(ValueError):
                core.legacy_grant(self.tenant, self.app, self.old | bad, self.now)
        self.setup_tenant("orgbravo")
        for bad in ({"_app_id": OLD_ORGBRAVO}, {"expires_in": 1}, {"business": "orgalpha"}):
            refresh.write_json(self.source, self.old | bad)
            self.cli("import-legacy", self.source, code=1)
            self.assertFalse(self.path.exists())

    def test_wrong_tenant_or_old_application(self):
        self.setup_tenant("orgbravo")
        args = argparse.Namespace(tenant=self.tenant, action="check")
        for app in (OLD_ORGBRAVO, APPS["orgalpha"], "1"):
            self.env["OE_APP_ID"] = app
            self.cli("import-legacy", self.source, code=1)
            self.assertEqual(self.setup_health(app)["issues"], ["configuration"])
            with self.assertRaisesRegex(grant_identity.Refused, "wrong_tenant"):
                grant_identity.perform(args, config_root=self.config, state_root=self.root)
        self.env["OE_APP_ID"] = self.app
        self.env.pop("OE_TENANT")
        self.cli("legacy-name", code=1)
        self.env["OE_TENANT"] = "orgalpha"
        self.cli("legacy-name", code=1)

    def test_mislabeled_candidate_withdraws_delivery(self):
        self.setup_tenant("orgalpha")
        self.cli("import-legacy", self.source)
        self.assertIn("verification_pending=1", self.cli("renew"))
        self.confirm_pending()
        self.assertTrue(self.setup_health(self.app)["delivered"])
        grant = refresh.private_json(self.path)
        refresh.write_json(self.path, grant | {"business": "orgbravo"})
        self.cli("renew", code=1)
        self.assertFalse(self.delivery.exists())
        self.cli("export-legacy", self.rollback, code=1)
        args = argparse.Namespace(tenant=self.tenant, action="check")
        with self.assertRaisesRegex(grant_identity.Refused, "candidate_app_mismatch"):
            grant_identity.perform(args, config_root=self.config, state_root=self.root)
        with self.assertRaises(ValueError):
            self.setup_health(self.app)

    def test_ready_replay_alias_and_uncertain(self):
        self.setup_tenant("orgbravo")
        self.cli("import-legacy", self.source)
        grant = refresh.private_json(self.path)
        alias = self.state / ("a" * 64 + ".json")
        refresh.write_json(alias, grant | {"source": "alias"})
        folder = self.state / ".renewal"
        folder.mkdir(mode=0o700)
        digest = refresh.fingerprint(grant["refresh_token"])
        journal = folder / (digest + ".json")
        fields = refresh.new_fields(dict(access_token="offline-replaced-access",
                                         refresh_token="offline-replaced-refresh",
                                         expires_in=86400, refresh_token_expires_in=604800),
                                    self.now, grant)
        refresh.write_json(journal, dict(state="ready", app_id=self.app, fields=fields,
                                         members=[self.name], versions={self.name: refresh.version(grant)}))
        self.cli("export-legacy", self.rollback, code=1)
        pending = self.cli("renew")
        self.assertIn("recovered=1", pending)
        self.assertIn("verification_pending=1", pending)
        self.confirm_pending()
        self.assertFalse(journal.exists())
        self.assertTrue((folder / ("spent-" + digest)).is_file())
        self.assertEqual(refresh.private_json(alias)["source"], "alias")
        self.assertEqual(refresh.private_json(alias)["refresh_token"], fields["refresh_token"])
        self.assertEqual(refresh.private_json(self.delivery)["access_token"], fields["access_token"])
        self.cli("export-legacy", self.rollback)
        self.assertEqual(refresh.private_json(self.rollback)["refresh_token"], fields["refresh_token"])
        pending = folder / (refresh.fingerprint(fields["refresh_token"]) + ".json")
        refresh.write_json(pending, dict(state="uncertain", app_id=self.app))
        self.assertIn("uncertain=1", self.cli("renew", code=1))
        self.assertTrue(pending.exists())
        self.assertFalse(self.delivery.exists())

    def test_unregistered_identity_cannot_publish(self):
        self.setup_tenant("orgalpha")
        self.cli("import-legacy", self.source)
        del self.env["OE_AUTHORIZED_PRINCIPAL"]
        self.cli("renew", code=1)
        self.assertFalse(self.delivery.exists())

    def test_request_contract(self):
        for tenant in APPS:
            self.setup_tenant(tenant)
            command = ("import json, sys; sys.path.insert(0, sys.argv[1]); import refresh; "
                       "print(json.dumps(refresh.renewal_request('example', 'example')))")
            raw = subprocess.check_output([sys.executable, "-ISB", "-c", command, ROOT / "oauth"],
                                          cwd=self.root, env=self.env)
            self.assertEqual(json.loads(raw), dict(app_id=int(self.app), secret="example",
                                                   grant_type="refresh_token", refresh_token="example"))


if __name__ == "__main__":
    unittest.main()
