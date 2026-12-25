"""Verify dashboard reservations against the scene and single-action SQLite entry points."""
import os
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "skills/oceanengine-ad-control-01/scripts"))
import single_action
import action_log
import action_fixture


class BrowserSwitchPermitTest(unittest.TestCase):
    target = ["--account", "101", "--project", "0202", "--field", "project-switch"]
    change = ["--old", "on", "--new", "off", "--reason", "离线核对项目开关"]

    def setUp(self):
        isolated = TemporaryDirectory(prefix="switch-permit-")
        self.addCleanup(isolated.cleanup)
        env = patch.dict(os.environ, {"CODEX_HOME": isolated.name, "OCEANENGINE_PROJECT_DIR": str(ROOT),
                                     "OCEANENGINE_KNOWLEDGE_DB": str(Path(isolated.name) / "knowledge.sqlite3")})
        env.start()
        self.addCleanup(env.stop)

    def single(self, command, key, *args, target=None):
        argv = [command, "--key", key, *(self.target if target is None else target), *args]
        return single_action.run(single_action.parser().parse_args(argv))

    def scene(self, command, *args):
        return action_log.run(action_log.parser().parse_args([command, "--session", "show", *args]))

    def test_existing_dispatched_receipt_and_unrelated_schema_survive_upgrade(self):
        with closing(single_action.ledger.open_db()) as db, db:
            db.execute("""CREATE TABLE actions(sessionId TEXT,actionKey TEXT,accountId TEXT,projectId TEXT,
                materialId TEXT,field TEXT,fieldLabel TEXT,oldValue TEXT,newValue TEXT,reason TEXT,
                status TEXT,observed TEXT,note TEXT,createdAt TEXT,dispatchedAt TEXT,updatedAt TEXT,
                roundId TEXT,evidenceScope TEXT,otherMetadata TEXT,PRIMARY KEY(sessionId,actionKey))""")
            db.execute("""INSERT INTO actions VALUES ('show','sent','101','0202','','project-switch','','on','off',
                '历史操作','uncertain','on',NULL,'before','issued','after','r1','project','保留')""")
        with closing(action_log.connect()) as db:
            row = action_log.find(db, "show", "sent")
            self.assertEqual((row["status"], row["dispatchedAt"], row["otherMetadata"], row["browserPermit"]),
                             ("uncertain", "issued", "保留", None))

    def test_original_manual_key_can_cancel_once_before_browser_commits(self):
        self.single("prepare", "key", "--anchor", "离线测试", *self.change)
        permits = [str(uuid4()), str(uuid4())]
        def reserve(permit):
            return self.single("dispatch", "key", "--observed", "on", "--browser-permit", permit)

        with ThreadPoolExecutor(max_workers=2) as pool:
            claims = list(pool.map(reserve, permits))
        claimed = [result for result in claims if result["proceed"]]
        self.assertEqual(len(claimed), 1)
        row = claimed[0]["receipt"]
        self.assertIn(row["browserPermit"], permits)
        self.assertEqual((row["status"], row["observed"], row["dispatchedAt"]), ("prepared", "on", None))
        self.assertFalse(self.single("dispatch", "key", "--observed", "on")["proceed"])
        with self.assertRaisesRegex(ValueError, "待核实"):
            self.single("prepare", "next", "--anchor", "离线测试", *self.change)
        with self.assertRaisesRegex(ValueError, "提交后"):
            self.single("finish", "key", "--status", "verified", "--observed", "off")

        cancelled = self.single("finish", "key", "--status", "skipped", "--note", "打开开关前撤回")["receipt"]
        self.assertEqual((cancelled["status"], cancelled["observed"], cancelled["browserPermit"],
                          cancelled["dispatchedAt"]), ("skipped", None, None, None))
        self.assertFalse(reserve(str(uuid4()))["proceed"])
        self.single("prepare", "next", "--anchor", "离线测试", *self.change)
        sent = self.single("dispatch", "next", "--observed", "on")
        self.assertTrue(sent["proceed"])
        self.assertIsNotNone(sent["receipt"]["dispatchedAt"])
        with self.assertRaisesRegex(ValueError, "实页回读"):
            self.single("finish", "next", "--status", "skipped", "--note", "已派发不能直接撤回")

    def test_reservation_validates_uuid_target_and_live_observation(self):
        self.single("prepare", "p", "--anchor", "离线测试", *self.change)
        with self.assertRaisesRegex(ValueError, "UUID"):
            self.single("dispatch", "p", "--observed", "on", "--browser-permit", "not-a-permit")
        wrong = ["--account", "101", "--project", "202", "--field", "project-switch"]
        with self.assertRaisesRegex(ValueError, "不符"):
            self.single("dispatch", "p", "--observed", "on", "--browser-permit", str(uuid4()), target=wrong)
        changed = self.single("dispatch", "p", "--observed", "off", "--browser-permit", str(uuid4()))
        self.assertFalse(changed["proceed"])
        self.assertIsNone(changed["receipt"]["browserPermit"])
        self.assertIsNone(changed["receipt"]["dispatchedAt"])
        material = self.target[:-1] + ["material-switch", "--material", "003"]
        self.single("prepare", "m", "--anchor", "离线测试", *self.change, target=material)
        with self.assertRaisesRegex(ValueError, "仅适用于项目开关"):
            self.single("dispatch", "m", "--observed", "on", "--browser-permit", str(uuid4()), target=material)
        self.assertTrue(self.single("dispatch", "m", "--observed", "on", target=material)["proceed"])

    def test_scene_scope_withdrawal_releases_field_and_same_round_before_commit(self):
        with closing(action_log.connect()) as db, db:
            config = single_action.ledger.start(db, SimpleNamespace(session_id="show", anchor="离线测试", accounts="101",
                                                time_zone=action_fixture.fixture_zone(), first_order_yuan=None))
            action_fixture.seed(db, config, {"101": [{"id": "0202"}]})
        self.scene("scope", "--allow", "project-switch")
        prepare = [*self.target, *self.change, "--round", "r1", "--evidence-scope", "project"]
        self.scene("prepare", "--key", "first", *prepare)
        first = self.scene("dispatch", "--key", "first", *self.target, "--observed", "on", "--browser-permit", str(uuid4()))
        self.assertTrue(first["proceed"])
        self.scene("scope", "--allow")
        self.assertEqual(self.scene("list", "--open")["receipts"], [])
        original = self.scene("list")["receipts"][0]
        self.assertEqual((original["status"], original["browserPermit"], original["dispatchedAt"]), ("skipped", None, None))
        self.scene("scope", "--allow", "project-switch")
        self.assertFalse(self.scene("dispatch", "--key", "first", *self.target, "--observed", "on")["proceed"])
        self.assertTrue(self.scene("prepare", "--key", "next", *prepare)["fresh"])
        self.assertTrue(self.scene("dispatch", "--key", "next", *self.target, "--observed", "on")["proceed"])


if __name__ == "__main__":
    unittest.main()
