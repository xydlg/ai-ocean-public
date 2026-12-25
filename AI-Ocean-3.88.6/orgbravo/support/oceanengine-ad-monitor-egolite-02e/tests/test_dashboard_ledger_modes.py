import os
import sys
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src" / "dashboard"))
import ledger
import action_fixture
from ledger import action_log, live_inventory, ledger as sessions


class DashboardLedgerModesTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        environment = patch.dict(os.environ, {"CODEX_HOME": directory.name})
        environment.start()
        self.addCleanup(environment.stop)
        previous_umask = os.umask(0o077)
        self.addCleanup(os.umask, previous_umask)
        self.config = {"id": "desk-ledger", "anchor": "测试主播", "accountId": "001", "goal": "观察本场订单",
                       "timeZone": action_fixture.fixture_zone(), "revision": 1, "mode": "observe",
                       "projectIds": [], "allowEnable": False, "allowPause": False}

    def configure(self, **changes):
        return ledger.run("configure", {**self.config, **changes})

    def command(self, name, *args):
        return action_log.run(action_log.parser().parse_args([name, "--session", self.config["id"], *args]))

    def prepare(self, key, project, target):
        return self.command("prepare", "--key", key, "--account", self.config["accountId"],
                            "--project", project, "--field", "project-switch", "--round", "r1",
                            "--old", "off" if target == "on" else "on", "--new", target, "--reason", "合成账本观测")

    def inventory(self):
        with closing(sessions.open_db()) as db:
            return live_inventory.view(db, sessions.config(db, self.config["id"]), self.config["accountId"])

    def test_empty_closed_session_can_grant_and_revoke_its_first_project(self):
        self.configure(aiOff=True)
        self.assertEqual(self.inventory()["projectLimitsFen"], {})
        self.assertEqual(self.command("scope")["allowedFields"], [])
        with self.assertRaisesRegex(ValueError, "未获得.*授权"):
            self.prepare("off-before-grant", "101", "off")

        grant = {"projectIds": ["101"], "allowPause": True}
        self.configure(revision=2, mode="auto", aiOff=False, **grant)
        self.assertEqual(self.command("scope")["allowedFields"], ["project-switch:off"])
        inventory = self.inventory()
        self.assertEqual(inventory["projectLimitsFen"], {"101": {}})
        account, sid = self.config["accountId"], self.config["id"]
        with closing(sessions.open_db()) as db, db:
            session = sessions.config(db, sid)
            now = datetime.now(timezone.utc)
            projects = {account: [{"id": "101"}]}
            action_fixture.observation(db, session, projects, "baseline", now - timedelta(minutes=3), 10)
            action_fixture.observation(db, session, projects, "r1", now - timedelta(minutes=1), 20)

        with self.assertRaisesRegex(ValueError, "未获得.*授权"):
            self.prepare("forbidden-direction", "101", "on")
        self.assert_revokes_pending(3, "suggest", grant, inventory)
        self.configure(revision=4, mode="auto", aiOff=False, **grant)
        self.assert_revokes_pending(5, "observe", grant, inventory)

    def assert_revokes_pending(self, revision, mode, grant, inventory):
        key = f"pending-before-{mode}"
        self.assertEqual(self.prepare(key, "101", "off")["receipt"]["status"], "prepared")
        self.configure(revision=revision, mode=mode, aiOff=mode == "observe", **grant)
        self.assertEqual(self.command("scope")["allowedFields"], [])
        with self.assertRaisesRegex(ValueError, "未获得.*授权"):
            self.command("dispatch", "--key", key, "--account", self.config["accountId"], "--project", "101",
                         "--field", "project-switch", "--observed", "on")
        receipt = next(receipt for receipt in self.command("list")["receipts"] if receipt["actionKey"] == key)
        self.assertEqual((receipt["status"], receipt["dispatchedAt"]), ("skipped", None))
        self.assertEqual(self.inventory(), inventory)

    def test_old_config_without_automatic_scope_keeps_registered_permissions(self):
        config = self.config
        account, sid = config["accountId"], config["id"]
        with closing(action_log.connect()) as db, db:
            session = sessions.start(db, SimpleNamespace(session_id=sid, anchor=config["anchor"], accounts=account,
                                                        time_zone=config["timeZone"], first_order_yuan=None))
            action_fixture.seed(db, session, {account: [{"id": "100"}, {"id": "101"}]})
            action_log.scope(db, session, ["project-switch"])
            db.execute("INSERT INTO dashboard_config VALUES(?,?)", (sid, 1))
            self.assertFalse(live_inventory.has_table(db, "dashboard_automatic_scopes"))

        old = {"mode": "auto", "projectIds": ["100", "101"], "allowEnable": True, "allowPause": True}
        self.configure(**old)
        self.assertEqual(self.command("scope")["allowedFields"], ["project-switch"])
        self.assertEqual(self.prepare("before-resync", "100", "on")["receipt"]["status"], "prepared")
        self.configure(revision=2, **old)
        self.assertEqual(self.command("scope")["allowedFields"], ["project-switch:off", "project-switch:on"])
        self.assertTrue(self.command("dispatch", "--key", "before-resync", "--account", account,
                                     "--project", "100", "--field", "project-switch", "--observed", "off")["proceed"])
        self.assertEqual(self.prepare("after-resync", "101", "off")["receipt"]["status"], "prepared")


if __name__ == "__main__":
    unittest.main()
