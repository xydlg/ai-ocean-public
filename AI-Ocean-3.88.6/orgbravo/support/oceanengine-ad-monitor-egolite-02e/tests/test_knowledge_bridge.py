"""Use temporary ledgers and a temporary configured project to exercise the real CLI entry points."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone


SCRIPTS = Path(__file__).resolve().parents[1]/"scripts"
PROJECT = Path(os.environ.get("OCEANENGINE_TEST_PROJECT_DIR") or Path(__file__).resolve().parents[3])


@unittest.skipUnless((PROJECT / "scripts/session-knowledge-bridge.mjs").is_file(), "knowledge project bridge unavailable")
class LocalKnowledgeWorkflow(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.project = Path(PROJECT).resolve()
        self.home = Path(self.temp.name)
        self.env = dict(os.environ, CODEX_HOME=str(self.home),PYTHONDONTWRITEBYTECODE="1")
        self.env.pop("OCEANENGINE_PROJECT_DIR",None)
        self.env.pop("OCEANENGINE_KNOWLEDGE_DB",None)

    def call(self, *args, packet=None, receipt=False):
        script = SCRIPTS/("action_log.py" if receipt else "session.py")
        proc=subprocess.run([sys.executable,str(script),*args],cwd=self.home,env=self.env,capture_output=True,
                            input=json.dumps(packet) if packet else None,text=True,timeout=15)
        self.assertEqual(proc.returncode,0,proc.stderr)
        return json.loads(proc.stdout)

    def enable(self):
        pointer=self.home/"oceanengine-ad-monitor-public/knowledge-project.path"
        pointer.parent.mkdir(exist_ok=True)
        pointer.write_text(str(self.project),encoding="utf8")

    def start(self,sid,*more):
        return self.call("start","--anchor","虚构主播","--accounts","0001","--session-id",sid,
                         "--goal","测试付费",*more)["knowledge"]

    def sample(self,sid):
        report={"accountId":"0001","day":"2026-01-01","capturedAt":"2026-01-01T12:00:20+08:00",
                "updated":"01-01 12:00更新","projects":[{"id":"110","name":"虚构项目","spend":10,"pay":1,
                "impr":100,"clicks":3,"materialCount":1,"materials":[{"id":"99","name":"虚构素材","spend":10,"pay":1}]}]}
        self.call("record","--session",sid,packet={"roundId":"r1","reports":[report],"errors":[]})

    def test_next_start_recovers_pending_close_and_freezes_reference(self):
        self.assertEqual(self.start("previous")["status"],"pending")
        self.sample("previous")
        closed=self.call("end","--session","previous")
        self.assertFalse(closed["active"])
        self.assertEqual(closed["knowledge"]["status"],"pending")
        self.enable()
        opening=self.start("next")
        self.assertEqual(opening["status"],"ready")
        self.assertEqual([(r["sessionId"],r["revision"]) for r in opening["references"]],[("live-previous",1)])
        self.assertEqual(opening["references"][0]["summary"]["observationCount"],1)
        self.assertEqual(self.start("next"),opening)
        db=sqlite3.connect(self.home/"oceanengine-ad-monitor-public/0.2e/sessions.sqlite3")
        try:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM knowledge_pending").fetchone()[0],0)
        finally:
            db.close()

    def test_verified_stop_preserves_account_proof_in_closed_review(self):
        self.enable()
        self.start("closed", "--autopilot")
        account = ["--session", "closed", "--account", "0001"]
        self.call("inventory", *account, packet={"projects": [{"id": "110"}], "evidence": "测试项目归属"})
        self.call("stop-delivery", "--session", "closed", "--key", "stop", receipt=True)
        self.call("readback", *account, packet={
            "accountId": "0001", "revision": 1, "complete": True,
            "capturedAt": datetime.now(timezone.utc).isoformat(), "evidence": "临时测试页刷新后核对一项",
            "projects": [{"id": "110", "switch": "off"}]})
        close = self.call("end", "--session", "closed", "--outcome", "verified_stopped")
        proof = close["knowledge"]["summary"]["liveLedger"]["deliveryAtClose"]
        self.assertEqual(proof, close["delivery"])
        self.assertTrue(proof["platformStopVerified"])
        self.assertEqual(proof["accounts"][0]["projectSwitches"], {"110": "off"})
        self.assertEqual(proof["accounts"][0]["evidence"], "临时测试页刷新后核对一项")
        self.assertEqual(self.call("end", "--session", "closed")["knowledge"], close["knowledge"])

    def test_end_and_post_close_finish_are_idempotent(self):
        self.enable()
        self.assertEqual(self.start("one","--autopilot")["status"],"ready")
        self.sample("one")
        self.call("inventory","--session","one","--account","0001",
                  packet={"projects":[{"id":"110"}],"evidence":"合成全量盘点"})
        self.call("stop-delivery","--session","one","--key","stop-request",receipt=True)
        identity=["--session","one","--key","r1/switch"]
        self.call("prepare",*identity,"--account","0001","--project","110","--field","project-switch",
                  "--old","on","--new","off","--reason","虚构观测",receipt=True)
        observed_target=["--account","0001","--project","110","--field","project-switch"]
        self.call("dispatch",*identity,*observed_target,"--observed","on",receipt=True)
        self.call("finish",*identity,"--status","uncertain","--note","等待回读",receipt=True)
        first=self.call("end","--session","one","--outcome","handed_off","--reason","测试中明确人工接手")["knowledge"]
        self.assertEqual(first["revision"],1)
        self.assertEqual(first["summary"]["liveLedger"]["deliveryAtClose"]["outcome"],"handed_off")
        self.assertEqual(first["summary"]["liveLedger"]["closeClockSource"],"end-command")
        self.assertEqual(first["summary"]["liveLedger"]["actionsByStatus"],{"uncertain":1})
        self.assertEqual(self.call("end","--session","one")["knowledge"],first)
        late=self.call("finish",*identity,*observed_target,"--status","verified","--observed","off",receipt=True)["knowledge"]
        self.assertEqual(late["revision"],2)
        self.assertEqual(late["summary"]["liveLedger"]["actionsByStatus"],{"verified":1})
        self.assertEqual(self.call("sync-knowledge","--session","one")["knowledge"],late)
