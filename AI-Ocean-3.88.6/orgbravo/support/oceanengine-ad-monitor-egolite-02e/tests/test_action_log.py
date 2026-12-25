import os
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import action_log
import action_fixture
import live_inventory
import session as live_session


def page_object(field, account="001", project="100", material=None):
    obj = ["--account", account, "--project", project, "--field", field]
    return [*obj, "--material", material] if material is not None else obj


class ReceiptTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        environment = patch.dict(os.environ, {"CODEX_HOME": directory.name})
        environment.start()
        self.addCleanup(environment.stop)
        self.projects = {
            "001": [{"id": "100", "bid": {"min": "1", "max": "50"}, "budget": {"min": "1", "max": "500"}},
                    {"id": "101"}, {"id": "123"}],
            "002": [{"id": pid} for pid in ("200", "201", "202")],
        }
        with closing(live_session.open_db()) as db, db:
            for key in ("one", "two"):
                live_session.start(db, SimpleNamespace(session_id=key, anchor="测试主播", accounts="001,002",
                                                       time_zone=action_fixture.fixture_zone(), first_order_yuan=None))
            action_fixture.seed(db, live_session.config(db, "one"), self.projects, materials={
                ("001", "100"): [{"id": "345"}, {"id": None, "name": "直播间画面"}],
            })

    def end(self):
        with closing(live_session.open_db()) as db, db:
            db.execute("UPDATE sessions SET active=0 WHERE id='one'")
            action_fixture.seed(db, live_session.config(db, "two"), self.projects)

    def cmd(self, command, *args, session="one"):
        return action_log.run(action_log.parser().parse_args([command, "--session", session, *args]))

    def plan(self, key="r1/bid", target="45.10", session="one", round_id="r1"):
        return self.cmd("prepare", "--key", key, "--account", "001", "--project", "100",
                        "--field", "bid", "--field-label", "目标转化出价（元）", "--old", "40",
                        "--new", target, "--reason", "本场订单与成本已核实",
                        *(["--round", round_id] if round_id else []), session=session)

    def project_switch(self, key, account, project, old, target, round_id="r1"):
        return self.cmd("prepare", "--key", key, "--account", account, "--project", project,
                        "--field", "project-switch", "--old", old, "--new", target, "--reason", "已核实开关与指令",
                        *(["--round", round_id] if round_id else []))

    def test_money_replay_and_verified_readback(self):
        self.cmd("scope", "--allow", "bid")
        plan = self.plan(target="045.1")
        self.assertTrue(plan["fresh"])
        self.assertEqual(plan["receipt"]["newValue"], "45.10")
        self.assertFalse(self.plan()["fresh"])
        with self.assertRaisesRegex(ValueError, "另一项变更"):
            self.plan(target="47")
        with self.assertRaisesRegex(ValueError, "提交后"):
            self.cmd("finish", "--key", "r1/bid", "--status", "verified", *page_object("bid"), "--observed", "45.1")
        def claim():
            return self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40.0")["proceed"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            claims = [pool.submit(claim) for _ in range(2)]
            self.assertEqual(sum(claimed.result() for claimed in claims), 1)
        with self.assertRaisesRegex(ValueError, "目标值"):
            self.cmd("finish", "--key", "r1/bid", "--status", "verified", *page_object("bid"), "--observed", "40")
        done = self.cmd("finish", "--key", "r1/bid", "--status", "verified", *page_object("bid"), "--observed", "45.1")
        self.assertEqual(done["receipt"]["status"], "verified")
        self.assertTrue(done["receipt"]["dispatchedAt"])
        self.assertEqual(self.cmd("list", "--open")["receipts"], [])
        with self.assertRaisesRegex(ValueError, "不可改写"):
            self.cmd("finish", "--key", "r1/bid", "--status", "skipped", *page_object("bid"), "--observed", "40", "--note", "改写")

    def test_each_observation_requires_exact_object_and_rejection_preserves_receipt(self):
        self.cmd("scope", "--allow", "material-switch")
        correct = page_object("material-switch", material="345")
        self.cmd("prepare", "--key", "material", *correct, "--old", "on", "--new", "off",
                 "--reason", "测试素材", "--round", "r1")
        wrong_objects = ([], ["--account", "001"], page_object("material-switch", "002", "100", "345"),
                         page_object("material-switch", "001", "101", "345"), page_object("project-switch"),
                         page_object("material-switch"), page_object("material-switch", material="live"),
                         page_object("material-switch", material="346"))
        for command, value, status in (("dispatch", "on", []), ("finish", "off", ["--status", "verified"])):
            before = self.cmd("list", "--open")["receipts"]
            for wrong in wrong_objects:
                with self.subTest(command=command, wrong=wrong), self.assertRaises(ValueError):
                    self.cmd(command, "--key", "material", *wrong, *status, "--observed", value)
            self.assertEqual(self.cmd("list", "--open")["receipts"], before)
            if command == "dispatch":
                self.assertTrue(self.cmd(command, "--key", "material", *correct, "--observed", value)["proceed"])
            else:
                with self.assertRaises(ValueError):
                    self.cmd("finish", "--key", "material", "--status", "skipped", "--observed", "on", "--note", "平台拒绝")
                self.cmd("finish", "--key", "material", "--status", "uncertain", "--note", "尚无回读")
                self.assertEqual(self.cmd(command, "--key", "material", *correct, *status,
                                          "--observed", value)["receipt"]["status"], "verified")

    def test_uncertain_blocks_new_key_until_reconciled_even_across_sessions(self):
        self.cmd("scope", "--allow", "bid")
        self.cmd("scope", "--allow", "bid", session="two")
        self.plan()
        self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
        self.cmd("finish", "--key", "r1/bid", "--status", "uncertain", "--note", "回读超时")
        self.assertFalse(self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")["proceed"])
        self.end()
        with self.assertRaisesRegex(ValueError, "待核实"):
            self.plan(key="r2/bid", session="two")
        with self.assertRaisesRegex(ValueError, "实页回读"):
            self.cmd("finish", "--key", "r1/bid", "--status", "skipped", "--note", "仍不清楚")
        self.cmd("finish", "--key", "r1/bid", "--status", "skipped", *page_object("bid"), "--observed", "40", "--note", "平台明确拒绝本次提交")
        self.assertTrue(self.plan(key="r2/bid", session="two")["fresh"])

    def test_ended_unsubmitted_plan_does_not_block_the_next_session(self):
        self.cmd("scope", "--allow", "bid")
        self.cmd("scope", "--allow", "bid", session="two")
        self.plan()
        self.end()
        self.assertTrue(self.plan(session="two")["fresh"])
        previous = self.cmd("list")["receipts"][0]
        self.assertEqual(previous["status"], "skipped")
        self.assertIsNone(previous["dispatchedAt"])

    def test_noop_and_concurrent_external_change(self):
        self.cmd("scope", "--allow", "bid")
        self.assertEqual(self.plan(target="40")["receipt"]["status"], "skipped")
        self.plan(key="r2")
        stale = self.cmd("dispatch", "--key", "r2", *page_object("bid"), "--observed", "42.00")
        self.assertFalse(stale["proceed"])
        self.assertEqual(stale["receipt"]["observed"], "42.00")
        self.assertIsNone(stale["receipt"]["dispatchedAt"])

    def test_budget_and_project_switch_are_independent_fields(self):
        self.cmd("scope", "--allow", "budget", "project-switch")
        obj = ("--account", "001", "--project", "100", "--reason", "本场回传已核对", "--round", "r1")
        budget = ("--key", "b", "--field", "budget", "--old", "unlimited", "--new", "320.50", *obj)
        with self.assertRaisesRegex(ValueError, "field-label"):
            self.cmd("prepare", *budget)
        receipt = self.cmd("prepare", *budget, "--field-label", "项目日预算（元）")["receipt"]
        self.assertEqual(receipt["oldValue"], "unlimited")
        self.assertEqual(receipt["newValue"], "320.50")
        toggle = ("--key", "p", "--field", "project-switch", "--old", "off", "--new", "on", *obj)
        with self.assertRaisesRegex(ValueError, "属于广告"):
            self.cmd("prepare", *toggle, "--material", "live")
        self.assertTrue(self.cmd("prepare", *toggle)["fresh"])
        self.assertTrue(self.cmd("dispatch", "--key", "p", *page_object("project-switch"), "--observed", "off")["proceed"])
        with self.assertRaisesRegex(ValueError, "开关取值"):
            self.cmd("finish", "--key", "p", "--status", "verified", *page_object("project-switch"), "--observed", "未记录")

    def test_scoped_fields_and_ended_session(self):
        self.cmd("scope", "--allow", "material-switch")
        args = ["--key", "s", "--project", "100", "--field", "material-switch", "--old", "on",
                "--new", "off", "--reason", "素材回传明确", "--round", "r1"]
        with self.assertRaisesRegex(ValueError, "户号列表"):
            self.cmd("prepare", *args, "--account", "003", "--material", "live")
        with self.assertRaisesRegex(ValueError, "素材 ID"):
            self.cmd("prepare", *args, "--account", "001")
        plan = self.cmd("prepare", *args, "--account", "001", "--material", "live")
        self.assertEqual(plan["receipt"]["materialId"], "live")
        self.assertTrue(self.cmd("dispatch", "--key", "s", *page_object("material-switch", material="live"), "--observed", "on")["proceed"])
        self.end()
        with self.assertRaisesRegex(ValueError, "场次已结束"):
            self.cmd("dispatch", "--key", "s", *page_object("material-switch", material="live"), "--observed", "on")
        self.cmd("finish", "--key", "s", "--status", "verified", *page_object("material-switch", material="live"), "--observed", "off")
        self.assertEqual(self.cmd("list")["receipts"][0]["accountId"], "001")

    def test_end_transaction_in_progress_prevents_dispatch(self):
        self.cmd("scope", "--allow", "bid")
        self.plan()
        with ThreadPoolExecutor(max_workers=1) as pool, closing(live_session.open_db()) as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("UPDATE sessions SET active=0 WHERE id='one'")
            claim = pool.submit(self.cmd, "dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
            with self.assertRaises(TimeoutError):
                claim.result(timeout=.05)
            db.commit()
            with self.assertRaisesRegex(ValueError, "场次已结束"):
                claim.result(timeout=5)
        self.assertIsNone(self.cmd("list")["receipts"][0]["dispatchedAt"])

    def test_read_only_default_and_revocation(self):
        self.assertEqual(self.cmd("scope")["allowedFields"], [])
        with self.assertRaisesRegex(ValueError, "授权"):
            self.plan()
        self.cmd("scope", "--allow", "bid", "budget")
        self.plan()
        with self.assertRaisesRegex(ValueError, "授权"):
            self.plan(session="two")
        self.assertEqual(self.cmd("scope", "--allow", "budget")["allowedFields"], ["budget"])
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
        self.cmd("scope", "--allow", "bid")
        self.assertFalse(self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")["proceed"])
        self.plan(key="r2")
        self.assertTrue(self.cmd("dispatch", "--key", "r2", *page_object("bid"), "--observed", "40")["proceed"])
        self.assertEqual(self.cmd("scope", "--allow")["allowedFields"], [])
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("dispatch", "--key", "r2", *page_object("bid"), "--observed", "40")
        self.assertEqual(self.cmd("finish", "--key", "r2", "--status", "verified", *page_object("bid"), "--observed", "45.10")["receipt"]["status"], "verified")

    def test_prepare_and_dispatch_require_owned_project_and_current_round(self):
        self.cmd("scope", "--allow", "bid", "project-switch")
        with self.assertRaisesRegex(ValueError, "归属"):
            self.project_switch("wrong-account", "002", "100", "on", "off")
        with self.assertRaisesRegex(ValueError, "轮次"):
            self.plan(round_id=None)
        with self.assertRaisesRegex(ValueError, "最近一轮"):
            self.plan(round_id="baseline")
        self.assertEqual(self.plan()["receipt"]["roundId"], "r1")
        with closing(live_session.open_db()) as db, db:
            action_fixture.observation(db, live_session.config(db, "one"), self.projects, "r2",
                                       datetime.now(timezone.utc), 30)
        with self.assertRaisesRegex(ValueError, "最近一轮"):
            self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
        self.assertIsNone(self.cmd("list", "--open")["receipts"][0]["dispatchedAt"])
        self.cmd("finish", "--key", "r1/bid", "--status", "skipped", "--note", "重新评价最新轮次")
        self.assertTrue(self.plan(key="next", round_id="r2")["fresh"])

    def test_explicit_amount_limits_checked_again_before_dispatch(self):
        self.cmd("scope", "--allow", "bid", "budget")
        for value in ("0.99", "50.01"):
            with self.assertRaisesRegex(ValueError, "金额范围"):
                self.plan(target=value)
        for pid, target in (("101", "20"), ("100", "unlimited")):
            with self.assertRaisesRegex(ValueError, "金额范围"):
                self.cmd("prepare", "--key", "budget", "--account", "001", "--project", pid,
                         "--field", "budget", "--field-label", "日预算", "--old", "30",
                         "--new", target, "--reason", "测试", "--round", "r1")
        self.plan(target="50")
        self.projects["001"][0]["bid"]["max"] = "49.99"
        with closing(live_session.open_db()) as db, db:
            live_inventory.register(db, live_session.config(db, "one"), "001", {
                "projects": self.projects["001"], "evidence": "本场收窄金额授权", "expectedRevision": 1,
            })
        with self.assertRaisesRegex(ValueError, "金额范围"):
            self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")

    def test_permission_expires_between_prepare_and_dispatch_without_a_new_round(self):
        self.cmd("scope", "--allow", "bid")
        self.plan()
        future = datetime.now(timezone.utc) + timedelta(minutes=10)
        original_check = live_session.require_decision_evidence
        with patch.object(live_session, "require_decision_evidence",
                          side_effect=lambda *args, **kw: original_check(*args, **kw, now=future)):
            with self.assertRaisesRegex(ValueError, "新鲜"):
                self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
        receipt = self.cmd("list", "--open")["receipts"][0]
        self.assertEqual((receipt["status"], receipt["roundId"], receipt["dispatchedAt"]), ("prepared", "r1", None))

    def test_stop_only_does_not_depend_on_aging_reports(self):
        self.cmd("scope", "--allow", "project-switch")
        with closing(live_session.open_db()) as db, db:
            live_session.record(db, live_session.config(db, "one"), {
                "roundId": "failed", "reports": [], "errors": [{"accountId": "001", "error": "中断"}],
            })
        with self.assertRaisesRegex(ValueError, "观测"):
            self.project_switch("optimize", "001", "100", "on", "off", round_id="failed")
        self.cmd("stop-delivery")
        with self.assertRaisesRegex(ValueError, "收场"):
            self.cmd("scope", "--allow", "bid")
        with self.assertRaisesRegex(ValueError, "归属"):
            self.project_switch("foreign", "001", "200", "on", "off", round_id=None)
        self.project_switch("close", "001", "100", "on", "off", round_id=None)
        self.assertTrue(self.cmd("dispatch", "--key", "close", *page_object("project-switch"), "--observed", "on")["proceed"])

    def test_legacy_prepared_receipt_cannot_acquire_regular_dispatch_without_evidence(self):
        # Create an existing ledger in the previous schema and open it through the regular entry point.
        with closing(live_session.open_db()) as db, db:
            db.execute("""CREATE TABLE actions(sessionId TEXT,actionKey TEXT,accountId TEXT,projectId TEXT,
                materialId TEXT,field TEXT,fieldLabel TEXT,oldValue TEXT,newValue TEXT,reason TEXT,
                status TEXT,observed TEXT,note TEXT,createdAt TEXT,dispatchedAt TEXT,updatedAt TEXT,
                PRIMARY KEY(sessionId, actionKey))""")
            db.execute("""INSERT INTO actions VALUES('one','r1/bid','001','100','','bid','出价',
                '40.00','45.10','合成旧记录','prepared',NULL,NULL,'2025-01-01',NULL,'2025-01-01')""")
        self.cmd("scope", "--allow", "bid")
        with self.assertRaisesRegex(ValueError, "轮次"):
            self.cmd("dispatch", "--key", "r1/bid", *page_object("bid"), "--observed", "40")
        self.cmd("finish", "--key", "r1/bid", "--status", "skipped", "--note", "旧收据缺少采样依据")
        self.assertTrue(self.plan(key="fresh")["fresh"])

    def test_stop_delivery_only_allows_closing_projects_and_cancels_old_prepared_actions(self):
        self.cmd("scope", "--allow", *action_log.FIELDS)
        self.plan()
        self.project_switch("old-enable", "001", "100", "off", "on")
        self.project_switch("old-disable", "002", "200", "on", "off")
        for key, pid in [("sent", "201"), ("unknown", "202")]:
            self.project_switch(key, "002", pid, "off", "on")
            self.assertTrue(self.cmd("dispatch", "--key", key, *page_object("project-switch", "002", pid), "--observed", "off")["proceed"])
        self.cmd("finish", "--key", "unknown", "--status", "uncertain", "--note", "平台尚未回读")

        self.assertEqual(self.cmd("stop-delivery")["allowedFields"], ["project-switch:off"])
        statuses = {r["actionKey"]: r["status"] for r in self.cmd("list")["receipts"]}
        self.assertEqual(statuses, {"r1/bid": "skipped", "old-enable": "skipped", "old-disable": "prepared",
                                    "sent": "dispatched", "unknown": "uncertain"})
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("dispatch", "--key", "old-enable", *page_object("project-switch"), "--observed", "off")
        with self.assertRaisesRegex(ValueError, "授权"):
            self.project_switch("new-enable", "001", "101", "off", "on")
        with self.assertRaisesRegex(ValueError, "授权"):
            self.plan(key="new-bid")
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("prepare", "--key", "new-material", "--account", "001", "--project", "100", "--material", "123",
                     "--field", "material-switch", "--old", "on", "--new", "off", "--reason", "场末")
        with self.assertRaisesRegex(ValueError, "户号列表"):
            self.project_switch("foreign", "003", "100", "on", "off")

        self.assertTrue(self.project_switch("close-100", "001", "100", "on", "off")["fresh"])
        self.assertTrue(self.project_switch("close-101", "001", "101", "on", "off")["fresh"])
        for key, account, pid in (("close-100", "001", "100"), ("close-101", "001", "101"), ("old-disable", "002", "200")):
            self.assertTrue(self.cmd("dispatch", "--key", key, *page_object("project-switch", account, pid), "--observed", "on")["proceed"])
            self.assertFalse(self.cmd("dispatch", "--key", key, *page_object("project-switch", account, pid), "--observed", "on")["proceed"])
            self.cmd("finish", "--key", key, "--status", "verified", *page_object("project-switch", account, pid), "--observed", "off")
        settled = self.cmd("finish", "--key", "unknown", "--status", "verified", *page_object("project-switch", "002", "202"), "--observed", "on")
        self.assertEqual(settled["receipt"]["status"], "verified")

    def test_stop_replay_does_not_regrant_after_withdrawal_or_end(self):
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("stop-delivery")
        self.cmd("scope", "--allow", "project-switch")
        stopped = self.cmd("stop-delivery")
        self.assertEqual(stopped, self.cmd("stop-delivery"))
        self.project_switch("old-close", "001", "123", "on", "off")
        self.cmd("scope", "--allow")
        self.assertEqual(self.cmd("stop-delivery")["allowedFields"], [])
        with self.assertRaisesRegex(ValueError, "授权"):
            self.cmd("dispatch", "--key", "old-close", *page_object("project-switch", project="123"), "--observed", "on")

        self.assertEqual(self.cmd("stop-delivery", "--key", "第二次明确停投")["allowedFields"], ["project-switch:off"])
        self.assertFalse(self.cmd("dispatch", "--key", "old-close", *page_object("project-switch", project="123"), "--observed", "on")["proceed"])
        self.project_switch("new-close", "001", "123", "on", "off")
        self.end()
        for key in ("stop-delivery", "第二次明确停投", "新键"):
            with self.assertRaisesRegex(ValueError, "已结束"):
                self.cmd("stop-delivery", "--key", key)
        with self.assertRaisesRegex(ValueError, "已结束"):
            self.cmd("dispatch", "--key", "new-close", *page_object("project-switch", project="123"), "--observed", "on")


if __name__ == "__main__":
    unittest.main()
