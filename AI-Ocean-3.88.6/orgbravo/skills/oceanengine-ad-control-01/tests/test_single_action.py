"""同一个临时账本内验证单笔操作、权限、遗留场次互斥与故障恢复。"""

import sys
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import single_action as single
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "support" / "oceanengine-ad-monitor-egolite-02e" / "tests"))
import action_fixture


class SingleActionTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        database = patch.object(single.ledger, "database_path", return_value=Path(directory.name) / "test.db")
        database.start()
        self.addCleanup(database.stop)
        self.obj = ["--account", "101", "--project", "202", "--field", "material-switch", "--material", "303"]

    def command(self, cmd, *args, key="message-01/a", obj=None):
        target = [] if cmd == "inspect" else (self.obj if obj is None else obj)
        raw = [cmd, "--key", key, *target, *args]
        return single.run(single.parser().parse_args(raw))

    def prepare(self, **kwargs):
        return self.command("prepare", "--anchor", "测试户甲", "--old", "on", "--new", "off",
                            "--reason", "单笔指令", **kwargs)

    def task_obj(self, task_id, field="premium-task-switch"):
        return ["--account", "101", "--project", "202", "--field", field, "--task", task_id]

    def test_exact_scope_no_scene_grant_and_verified_readback(self):
        receipt = self.prepare()["receipt"]
        self.assertFalse(self.prepare()["fresh"])
        self.assertEqual(single.ledger.profiles()["profiles"], [{"anchor": "测试户甲", "accountIds": ["101"]}])
        with self.assertRaisesRegex(ValueError, "另一主播"):
            self.command("prepare", "--anchor", "测试户乙", "--old", "on", "--new", "off", "--reason", "重放")
        with closing(single.action_log.connect()) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM action_scope").fetchone()[0], 0)
        old = single.action_log.parser().parse_args(["dispatch", "--session", receipt["sessionId"],
                                                   "--key", receipt["actionKey"], *self.obj, "--observed", "on"])
        with self.assertRaisesRegex(ValueError, "授权"):
            single.action_log.run(old)
        wrong_target = self.obj[:-1] + ["404"]
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("dispatch", "--observed", "on", obj=wrong_target)
        self.assertTrue(self.command("dispatch", "--observed", "on")["proceed"])
        self.assertFalse(self.command("dispatch", "--observed", "on")["proceed"])
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("finish", "--observed", "off", "--status", "verified", obj=wrong_target)
        with self.assertRaisesRegex(ValueError, "目标值"):
            self.command("finish", "--observed", "on", "--status", "verified")
        self.assertEqual(self.command("finish", "--observed", "off", "--status", "verified")["receipt"]["status"], "verified")
        self.assertEqual(self.command("inspect")["receipt"]["status"], "verified")
        self.assertFalse(self.prepare()["fresh"])
        self.assertFalse(self.command("dispatch", "--observed", "on")["proceed"])

    def test_uncertain_blocks_both_single_and_scene_and_remains_reconcilable(self):
        self.prepare()
        self.command("dispatch", "--observed", "on")
        self.command("finish", "--status", "uncertain", "--note", "断线")
        self.assertFalse(self.command("dispatch", "--observed", "on")["proceed"])
        with self.assertRaisesRegex(ValueError, "待核实"):
            self.prepare(key="another")
        with closing(single.action_log.connect()) as db, db:
            scene = single.ledger.start(db, single.SimpleNamespace(session_id="scene", anchor="测试户甲", accounts="101",
                time_zone=action_fixture.fixture_zone(), first_order_yuan=None, autopilot=True))
            action_fixture.seed(db, scene, {"101": [{"id": "202"}]}, materials={
                ("101", "202"): [{"id": "303"}],
            })
        legacy_args = ["prepare", "--session", "scene", "--key", "scene-action", "--round", "r1", *self.obj,
                       "--old", "on", "--new", "off", "--reason", "已授权场次"]
        def scene_prepare():
            return single.action_log.run(single.action_log.parser().parse_args(legacy_args))
        with self.assertRaisesRegex(ValueError, "待核实"):
            scene_prepare()
        self.command("finish", "--status", "verified", "--observed", "off")
        self.assertTrue(scene_prepare()["fresh"])
        with self.assertRaisesRegex(ValueError, "待核实"):
            self.prepare(key="another")

    def test_numeric_field_evidence_and_manual_value_change(self):
        for field in ("budget", "bid"):
            obj = ["--account", "101", "--project", "202", "--field", field]
            with self.subTest(field=field):
                args = ["--anchor", "测试户甲", "--old", "500", "--new", "550", "--reason", "本次指定金额"]
                with self.assertRaisesRegex(ValueError, "field-label"):
                    self.command("prepare", *args, key=field, obj=obj)
                self.command("prepare", *args, "--field-label", "实测口径", key=field, obj=obj)
                result = self.command("dispatch", "--observed", "505", key=field, obj=obj)
                self.assertFalse(result["proceed"])
                self.assertEqual(result["receipt"]["status"], "skipped")

    def test_task_receipt_binds_exact_id_and_blocks_replay_until_readback(self):
        task_id = "9900000000000000001"
        obj = self.task_obj(task_id)
        sibling = self.task_obj("9900000000000000002")
        receipt = self.prepare(obj=obj)["receipt"]
        self.assertEqual(receipt["taskId"], task_id)
        self.assertEqual(receipt["materialId"], "")
        self.assertFalse(self.prepare(obj=obj)["fresh"])
        with self.assertRaisesRegex(ValueError, "另一项变更"):
            self.prepare(obj=sibling)
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("dispatch", "--observed", "on", obj=sibling)
        self.assertTrue(self.command("dispatch", "--observed", "on", obj=obj)["proceed"])
        self.assertFalse(self.command("dispatch", "--observed", "on", obj=obj)["proceed"])
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("finish", "--status", "verified", "--observed", "off", obj=sibling)
        with self.assertRaisesRegex(ValueError, "目标值"):
            self.command("finish", "--status", "verified", "--observed", "on", obj=obj)
        self.command("finish", "--status", "uncertain", "--note", "回读断线", obj=obj)
        with self.assertRaisesRegex(ValueError, "待核实"):
            self.prepare(key="retry", obj=obj)
        self.assertTrue(self.prepare(key="sibling", obj=sibling)["fresh"])
        self.assertTrue(self.prepare(key="material", obj=self.obj[:-1] + [task_id])["fresh"])
        self.command("finish", "--status", "verified", "--observed", "off", obj=obj)
        recovered = self.command("inspect")["receipt"]
        self.assertEqual((recovered["taskId"], recovered["status"]), (task_id, "verified"))
        next_action = self.command("prepare", "--anchor", "测试户甲", "--old", "off", "--new", "on",
                                   "--reason", "重新开启", key="new-decision", obj=obj)
        self.assertTrue(next_action["fresh"])
        self.assertTrue(self.command("dispatch", "--observed", "off", key="new-decision", obj=obj)["proceed"])
        result = self.command("finish", "--status", "verified", "--observed", "on", key="new-decision", obj=obj)
        self.assertEqual(result["receipt"]["observed"], "on")

    def test_task_id_and_switch_values_are_required_and_task_is_single_only(self):
        obj = self.task_obj("003")
        invalid = [obj[:-2], self.task_obj("live"), self.task_obj("3..."), obj + ["--material", "003"],
                   self.obj + ["--task", "003"]]
        for target in invalid:
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "--task"):
                self.prepare(obj=target)
        receipt = self.prepare(obj=obj)["receipt"]
        self.assertEqual(receipt["taskId"], "003")
        with self.assertRaisesRegex(ValueError, "开关取值"):
            self.command("dispatch", "--observed", "未生效", obj=obj)
        with closing(single.action_log.connect()) as db, db:
            scene = single.ledger.start(db, single.SimpleNamespace(session_id="scene", anchor="测试户甲",
                accounts="101", time_zone="Asia/Shanghai", first_order_yuan=None, autopilot=True))
            self.assertNotIn("premium-task-switch", scene["allowedFields"])
            with self.assertRaisesRegex(ValueError, "授权"):
                single.action_log.require_scope(db, scene, "premium-task-switch", "on")
        for args in (["dispatch", "--observed", "on"], ["finish", "--status", "skipped", "--note", "绕过任务核对"]):
            cmd = single.action_log.parser().parse_args([*args, "--session", receipt["sessionId"],
                                                       "--key", receipt["actionKey"]])
            with self.assertRaisesRegex(ValueError, "单笔入口"):
                single.action_log.run(cmd)
        history = single.action_log.parser().parse_args(["list", "--session", receipt["sessionId"]])
        self.assertEqual(single.action_log.run(history)["receipts"][0]["taskId"], "003")

    def test_task_percent_is_distinct_from_switch_and_reconciles_in_percent_units(self):
        task_id = "9900000000000000001"
        obj = self.task_obj(task_id, "premium-task-percent")
        def prepare(old, target, key):
            return self.command("prepare", "--anchor", "测试户甲", "--old", old, "--new", target,
                                "--reason", "调整任务上调比例", key=key, obj=obj)

        row = prepare("005.00", "10.0", "rate")["receipt"]
        self.assertEqual((row["taskId"], row["valueUnit"], row["oldValue"], row["newValue"]),
                         (task_id, "%", "5", "10"))
        self.assertFalse(prepare("5", "10", "rate")["fresh"])
        with self.assertRaisesRegex(ValueError, "待核实"):
            prepare("5", "20", "another-rate")
        self.assertTrue(self.prepare(key="switch", obj=self.task_obj(task_id))["fresh"])
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("dispatch", "--observed", "on", key="rate", obj=self.task_obj(task_id))
        self.assertTrue(self.command("dispatch", "--observed", "5.0", key="rate", obj=obj)["proceed"])
        self.assertFalse(self.command("dispatch", "--observed", "5.00", key="rate", obj=obj)["proceed"])
        self.command("finish", "--status", "uncertain", "--note", "等待回读", key="rate", obj=obj)
        with self.assertRaisesRegex(ValueError, "目标值"):
            self.command("finish", "--status", "verified", "--observed", "0.1", key="rate", obj=obj)
        self.command("finish", "--status", "verified", "--observed", "10.000", key="rate", obj=obj)
        recovered = self.command("inspect", key="rate")["receipt"]
        self.assertEqual((recovered["taskId"], recovered["observed"], recovered["status"]),
                         (task_id, "10", "verified"))
        self.assertEqual(prepare("10", "10.00", "no-change")["receipt"]["status"], "skipped")

    def test_task_percent_rejects_ambiguous_input_and_requires_single_task_identity(self):
        obj = self.task_obj("003", "premium-task-percent")
        args = ["--anchor", "测试户甲", "--old", "5", "--reason", "调整任务上调比例"]
        for value in ("10%", "-1", "1e1", "NaN", "off", "unlimited", ""):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "百分数"):
                self.command("prepare", *args, "--new", value, obj=obj)
        for target in (obj[:-2], obj + ["--material", "003"]):
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "--task"):
                self.command("prepare", *args, "--new", "10", obj=target)
        row = self.command("prepare", *args, "--new", "0.050", obj=obj)["receipt"]
        self.assertEqual(row["newValue"], "0.05")
        with closing(single.action_log.connect()) as db, db:
            scene = single.ledger.start(db, single.SimpleNamespace(session_id="scene", anchor="测试户甲",
                accounts="101", time_zone="Asia/Shanghai", first_order_yuan=None, autopilot=True))
            self.assertNotIn("premium-task-percent", scene["allowedFields"])
            with self.assertRaisesRegex(ValueError, "授权"):
                single.action_log.require_scope(db, scene, "premium-task-percent", "10")
        old = single.action_log.parser().parse_args(["dispatch", "--session", row["sessionId"],
                                                   "--key", row["actionKey"], "--observed", "5"])
        with self.assertRaisesRegex(ValueError, "单笔入口"):
            single.action_log.run(old)
        stale = self.command("dispatch", "--observed", "6", obj=obj)
        self.assertFalse(stale["proceed"])
        self.assertEqual(stale["receipt"]["observed"], "6")


    def test_same_key_cannot_reassign_child_type_or_reason_for_restore(self):
        # A video and a task may have the exact same ID within one project.
        task = self.task_obj("303")
        self.prepare(obj=self.obj)
        with self.assertRaisesRegex(ValueError, "另一项变更"):
            self.prepare(obj=task)
        with self.assertRaisesRegex(ValueError, "依据|原因"):
            self.command("prepare", "--anchor", "测试户甲", "--reason", "另一种停投原因",
                         "--old", "on", "--new", "off", obj=self.obj)
        self.assertTrue(self.command("dispatch", "--observed", "on", obj=self.obj)["proceed"])
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("finish", "--status", "verified", "--observed", "off", obj=task)
        with self.assertRaisesRegex(ValueError, "不符"):
            self.command("finish", "--status", "verified", "--observed", "off",
                         obj=["--account","101","--project","999","--field","material-switch","--material","303"])
        self.assertEqual(self.command("inspect")["receipt"]["reason"], "单笔指令")
        self.assertEqual(self.command("finish", "--status", "verified", "--observed", "off", obj=self.obj)["receipt"]["status"], "verified")


if __name__ == "__main__":
    unittest.main()
