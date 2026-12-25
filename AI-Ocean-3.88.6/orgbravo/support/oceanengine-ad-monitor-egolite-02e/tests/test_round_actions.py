import json
import os
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import action_fixture
import action_log
import session


class RoundActionTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        environment = patch.dict(os.environ, {"CODEX_HOME": home.name})
        environment.start()
        self.addCleanup(environment.stop)
        self.projects = {"10": [{"id": "21", "bid": {"min": "1", "max": "50"}}, {"id": "22"}]}
        self.materials = {("10", "21"): [{"id": "001"}, {"id": "002"}, {"id": None, "name": "直播间画面"}],
                          ("10", "22"): [{"id": "003"}]}
        with closing(session.open_db()) as db, db:
            self.config = session.start(db, SimpleNamespace(session_id="scene", anchor="合成", accounts="10",
                first_order_yuan=None, autopilot=True, time_zone=action_fixture.fixture_zone()))
            action_fixture.seed(db, self.config, self.projects, materials=self.materials)

    def cmd(self, command, *args):
        return action_log.run(action_log.parser().parse_args([command, "--session", "scene", *args]))

    def obj(self, field, material=None):
        return ["--account", "10", "--project", "21", "--field", field,
                *(["--material", material] if material else [])]

    def prepare(self, key, field="bid", old="10", new="11", material=None, round_id="r1"):
        return self.cmd("prepare", "--key", key, *self.obj(field, material), "--old", old, "--new", new,
                        "--reason", "合成比较窗口", *(["--round", round_id] if round_id else []),
                        *(["--field-label", "元"] if field == "bid" else []))

    def test_two_keys_racing_then_replayed_after_verified_only_one_permit(self):
        barrier = Barrier(2)
        def send(key):
            barrier.wait(timeout=8)
            try:
                self.prepare(key)
            except ValueError as exc:
                self.assertRegex(str(exc), "待核实|已发放")
                return False
            self.assertTrue(self.cmd("dispatch", "--key", key, *self.obj("bid"), "--observed", "10")["proceed"])
            self.cmd("finish", "--key", key, *self.obj("bid"), "--status", "verified", "--observed", "11")
            return True
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(send, ("a", "b")))
        self.assertEqual(sum(results), 1)
        winner = ("a", "b")[results.index(True)]
        self.assertFalse(self.prepare(winner)["fresh"])
        with self.assertRaisesRegex(ValueError, "本轮.*已发放"):
            self.prepare("restarted-key", old="11", new="12.10")
        with closing(session.open_db()) as db, db:
            action_fixture.observation(db, self.config, self.projects, "r2", datetime.now(timezone.utc), 30)
        self.assertTrue(self.prepare("new-window", old="11", new="12.10", round_id="r2")["fresh"])

    def test_old_duplicate_history_opens_and_old_prepared_key_cannot_send_again(self):
        self.prepare("first")
        self.cmd("dispatch", "--key", "first", *self.obj("bid"), "--observed", "10")
        self.cmd("finish", "--key", "first", *self.obj("bid"), "--status", "verified", "--observed", "11")
        with closing(action_log.connect()) as db, db:
            previous = dict(db.execute("SELECT * FROM actions WHERE actionKey='first'").fetchone())
            for key in ("old-verified", "old-prepared"):
                past = {**previous, "actionKey": key}
                if key == "old-prepared":
                    past.update(status="prepared", dispatchedAt=None, observed=None)
                db.execute("INSERT INTO actions VALUES("+",".join("?" for _ in past)+")", tuple(past.values()))
        with self.assertRaisesRegex(ValueError, "本轮.*已发放"):
            self.cmd("dispatch", "--key", "old-prepared", *self.obj("bid"), "--observed", "10")
        self.assertEqual(len(self.cmd("list")["receipts"]), 3)

    def test_per_material_two_point_scope_and_historical_rows_without_ids(self):
        current = {("10", "21"): [{"id": "001"}, {"id": "003"}, {"id": "004"}, {"id": "002"}, {"id": "002"},
                                   {"name": "直播间画面"}]}
        with closing(session.open_db()) as db, db:
            action_fixture.observation(db, self.config, self.projects, "r2", datetime.now(timezone.utc), 30,
                                       materials=current)
        for mid in ("002", "003", "004", "005", "live"):
            with self.subTest(mid=mid), self.assertRaisesRegex(ValueError, "两次有效观测"):
                self.prepare("invalid-"+mid, "material-switch", "on", "off", mid, "r2")
        self.assertTrue(self.prepare("material", "material-switch", "on", "off", "001", "r2")["fresh"])
        with closing(session.open_db()) as db, db:
            prior = json.loads(db.execute("SELECT result FROM rounds WHERE round_id='r2'").fetchone()[0])
            for project in prior["accounts"][0]["projects"]:
                project.pop("observedMaterialIds", None)
            db.execute("UPDATE rounds SET result=? WHERE round_id='r2'", (json.dumps(prior),))
        with self.assertRaisesRegex(ValueError, "两次有效观测"):
            self.cmd("dispatch", "--key", "material", *self.obj("material-switch", "001"), "--observed", "on")

    def test_stop_can_close_project_after_round_was_used_with_pending_bid(self):
        self.prepare("open", "project-switch", "off", "on")
        self.cmd("dispatch", "--key", "open", *self.obj("project-switch"), "--observed", "off")
        self.cmd("finish", "--key", "open", *self.obj("project-switch"), "--status", "verified", "--observed", "on")
        self.prepare("bid")
        self.cmd("dispatch", "--key", "bid", *self.obj("bid"), "--observed", "10")
        self.cmd("finish", "--key", "bid", "--status", "uncertain", "--note", "待核")
        self.cmd("stop-delivery")
        self.prepare("close", "project-switch", "on", "off", round_id=None)
        self.assertTrue(self.cmd("dispatch", "--key", "close", *self.obj("project-switch"), "--observed", "on")["proceed"])
        self.assertEqual({r["actionKey"] for r in self.cmd("list", "--open")["receipts"]}, {"bid", "close"})
