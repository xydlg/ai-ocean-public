"""在临时场次库覆盖平台回读、人工交接及旧账本，不访问平台。"""
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import action_log
import live_inventory as delivery
import session


class InventoryTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        env = patch.dict(os.environ, CODEX_HOME=home.name)
        env.start()
        self.addCleanup(env.stop)
        self.db = action_log.connect()
        self.addCleanup(self.db.close)
        self.scope = self.start("one")

    def start(self, key):
        return session.start(self.db, SimpleNamespace(session_id=key, anchor="测试主播", accounts="101,202",
                             time_zone="Asia/Taipei", first_order_yuan=None, autopilot=True))

    def inventory(self, account, projects, **rest):
        return delivery.register(self.db, self.scope, account,
                                 dict(projects=projects, evidence="按本场归属盘点全部项目", **rest))

    def readback(self, account, states, *, complete=True, at=None, revision=1):
        return delivery.capture_readback(self.db, self.scope, account, {
            "accountId":account,"revision":revision, "capturedAt":delivery.utc_text(at or delivery.utc_now()),
            "projects":[{"id":p,"switch":s} for p,s in states.items()], "complete":complete,
            "evidence":"测试用全页回读"})

    def test_scope_is_bound_to_show_account_project_and_revision(self):
        row = {"id":"41","budget":{"min":"20","max":"50.01"}}
        self.assertEqual(self.inventory("101",[row])["revision"],1)
        self.assertEqual(self.inventory("101",[row])["revision"],1)
        other = self.start("two")
        self.db.commit()
        with self.assertRaisesRegex(ValueError,"另一活跃场次"):
            with self.db:
                delivery.register(self.db, other, "101", {"projects":[row],"evidence":"第二场"})
        # Rollback only the rejected command, not the earlier inventory.
        self.assertEqual(delivery.view(self.db,self.scope,"101")["revision"],1)
        delivery.require_project(self.db,"one","101","41","budget","50.01")
        for field, value in [("budget","19.99"),("budget","50.02"),("budget","unlimited"),("bid","1")]:
            with self.assertRaises(ValueError):
                delivery.require_project(self.db,"one","101","41",field,value)
        with self.assertRaises(ValueError):
            delivery.require_project(self.db,"one","202","41","project-switch","off")
        with self.assertRaisesRegex(ValueError,"版本"):
            self.inventory("101",[{"id":"41"}])
        with self.assertRaisesRegex(ValueError,"保留"):
            self.inventory("101",[],expectedRevision=1)
        self.inventory("101",[{"id":"41"}],expectedRevision=1)
        with self.assertRaises(ValueError):
            delivery.require_project(self.db,"one","101","41","budget","30")

    def test_close_needs_current_full_readback_of_every_owned_project_and_account(self):
        self.inventory("101",[{"id":"41"},{"id":"42"}])
        self.inventory("202",[])
        delivery.begin_stop(self.db,"one")
        with self.assertRaisesRegex(ValueError,"尚未核实"):
            delivery.end(self.db,self.scope,None,None)
        with self.assertRaisesRegex(ValueError, "完整户号"):
            delivery.capture_readback(self.db,self.scope,"101",{"accountId":"202","revision":1})
        with self.assertRaisesRegex(ValueError, "归属待核实"):
            delivery.capture_readback(self.db,self.scope,"101",{"accountId":"101","complete":True,"unlistedProjectIds":["99"]})
        partial = self.readback("101",{"41":"off","42":"unknown"})
        self.assertFalse(partial["platformStopVerified"])
        with self.assertRaises(ValueError):
            self.readback("101",{"41":"off"},revision=2)
        self.readback("202",{},complete=False)
        # A later independent read is needed when a page was missing.
        now = delivery.utc_now() + timedelta(seconds=1)
        with patch.object(delivery,"utc_now",return_value=now):
            self.readback("101",{"41":"off","42":"off"})
            self.assertFalse(delivery.settlement(self.db,self.scope)["platformStopVerified"])
            self.readback("202",{})
            self.assertTrue(delivery.settlement(self.db,self.scope)["platformStopVerified"])
        with patch.object(delivery,"utc_now",return_value=now+timedelta(minutes=7)):
            self.assertFalse(delivery.settlement(self.db,self.scope)["platformStopVerified"])
        with patch.object(delivery,"utc_now",return_value=now):
            result = delivery.end(self.db,self.scope,"verified_stopped",None)
        self.assertTrue(result["platformStopVerified"])

    def test_pending_other_receipt_blocks_close_and_a_later_write_invalidates_readback(self):
        self.inventory("101",[{"id":"41"}])
        self.inventory("202",[])
        self.start("another")
        delivery.begin_stop(self.db,"one")
        stamp = delivery.utc_now()
        self.readback("101",{"41":"off"})
        self.readback("202",{})
        self.db.execute("""INSERT INTO actions(sessionId,actionKey,accountId,projectId,materialId,field,fieldLabel,
                      oldValue,newValue,reason,status,createdAt,updatedAt) VALUES
                      ('another','request','101','41','','project-switch','','off','on','测试','prepared',?,?)""",
                        (delivery.utc_text(stamp),delivery.utc_text(stamp)))
        open_result = delivery.settlement(self.db,self.scope)
        self.assertFalse(open_result["platformStopVerified"])
        self.assertEqual(open_result["pendingActions"][0]["actionKey"],"request")
        later = delivery.utc_text(stamp+timedelta(seconds=1))
        self.db.execute("UPDATE actions SET status='verified',dispatchedAt=?,updatedAt=?",(later,later))
        self.assertFalse(delivery.settlement(self.db,self.scope)["platformStopVerified"])
        with self.assertRaises(ValueError):
            delivery.end(self.db,self.scope,"readonly",None)
        handoff = delivery.end(self.db,self.scope,"handed_off","用户现场接手")
        self.assertFalse(handoff["platformStopVerified"])

    def test_legacy_end_does_not_create_stop_proof(self):
        self.db.execute("DELETE FROM delivery_lifecycle WHERE session_id='one'")
        with self.assertRaises(ValueError):
            delivery.end(self.db,self.scope,"readonly",None)
        closed = dict(self.scope,active=False)
        self.assertEqual(delivery.end(self.db,closed,None,None),
                         {"outcome":"legacy_ended","platformStopVerified":False})
