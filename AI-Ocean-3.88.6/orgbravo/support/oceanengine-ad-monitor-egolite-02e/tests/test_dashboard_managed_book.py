import json
import os
import sys
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src" / "dashboard"))
import ledger
import action_fixture

book, log, session = ledger.book, ledger.action_log, ledger.ledger


class FullLedgerTest(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        allow="budget.increase,bid.decrease,materialSwitch.pause,premiumSwitch.pause,premiumRate.increase,createPremium.create"
        env=patch.dict(os.environ,{"CODEX_HOME":tmp.name,"AI_OCEAN_DASHBOARD_DIR":tmp.name,
            "OCEANENGINE_KNOWLEDGE_DB":str(Path(tmp.name)/"knowledge.sqlite3"),
            "AI_OCEAN_MANAGED_AUTO":allow,"AI_OCEAN_MANAGED_CONFIRM":allow,"AI_OCEAN_PLAN_SHUTDOWN":"1"})
        env.start(); self.addCleanup(env.stop)
        self.addCleanup(os.umask,os.umask(0o077))
        self.sid,self.aid,self.pid="book-01","001","002"
        self.at=book.milliseconds()
        self.bid_terms={"optimizationGoal":"首单","pricingBasis":"目标转化出价","stepFen":10}
        self.common=dict(accountId=self.aid,projectId=self.pid,edition="standard",expiresAt=self.at+120000,
                         maxCount=2,cooldownSec=0,automatic=False)
        self.grants=[dict(self.common,kind="budget",direction="increase",minFen=5000,maxFen=20000,maxDeltaFen=5000,maxTotalDeltaFen=6000),
                     dict(self.common,kind="bid",direction="decrease",minFen=500,maxFen=2200,maxDeltaFen=200,maxTotalDeltaFen=400),
                     dict(self.common,kind="materialSwitch",direction="pause",materialId="003",automatic=True),
                     dict(self.common,kind="premiumRate",direction="increase",taskId="004",minRate="2",maxRate="19.5"),
                     dict(self.common,kind="premiumSwitch",direction="pause",taskId="004"),
                     dict(self.common,kind="createPremium",direction="create",templateDigest="e"*64)]
        self.policy={"extraGrants":self.grants,"budgetAllocation":{"totalFen":20000,"accounts":[{"accountId":self.aid,"limitFen":20000}]}}
        self.cfg=dict(id=self.sid,accountId=self.aid,projectIds=[],automaticProjectIds=[],observedProjectIds=[self.pid],
                      mode="auto",revision=1,policyGeneration=1,anchor="离线",goal="验证",timeZone=action_fixture.fixture_zone(),
                      planId="plan-01",planAiMember=True,allowEnable=False,allowPause=False,policyV1=self.policy)
        self.req=dict(sessionId=self.sid,accountId=self.aid,projectId=self.pid,kind="budget",key="key-01",source="confirm",
                      revision=1,expiresAt=self.common["expiresAt"],roundId="r2",proposalDigest="c"*64,expected=10000,target=13000)

    def seed(self, bid_points=None, material_count=None):
        ledger.run("configure",self.cfg)
        with closing(session.open_db()) as db, db:
            cfg=session.config(db,self.sid)
            for i in (1,2):
                stamp=(datetime.now(timezone.utc)-timedelta(minutes=3-i)).astimezone(ZoneInfo(cfg["timeZone"]))
                updated=stamp.strftime("%m-%d %H:%M更新")
                raw={"accountId":self.aid,"day":stamp.date().isoformat(),"updated":updated,"capturedAt":stamp.isoformat(),
                     "pageUpdates":[{"page":1,"updated":updated}],
                     "projects":[{"id":self.pid,"switchOn":True,"budget":100,"bid":22,
                                  "bidTerms":bid_points[i-1] if bid_points is not None else self.bid_terms,"spend":20+i,"impr":30,"clicks":1,
                                  "pay":1,"materials":[{"id":"003","switchOn":True}]}]}
                if material_count is not None:
                    raw["projects"][0]["controlMaterials"]=[dict(accountId=self.aid,projectId=self.pid,materialId="003",
                        day=raw["day"],platformTime=updated,enabled=True,enabledCount=material_count)]
                session.record(db,cfg,{"dashboardRevision":1,"browserEvidenceDigest":"b"*64,
                                       "roundId":"r"+str(i),"reports":[raw],"errors":[]})

    def close(self):
        scope={"closeId":"batch-01","inventoryRevision":1,"accountId":self.aid,"projectIds":[self.pid],"revision":2,"expiresAt":self.at+20000}
        ledger.run("close",{**self.cfg,"revision":2,"closeGrant":scope})
        return dict(sessionId=self.sid,accountId=self.aid,projectId=self.pid,key="close-once",kind="projectSwitch",source="close",
                    expected=True,target=False,revision=2,inventoryRevision=1,closeId=scope["closeId"],expiresAt=scope["expiresAt"])

    def ticket(self,r):
        if r["source"]!="close":
            ledger.run("authorize",{"request":r})
        ledger.run("prepare",{"request":r})
        ticket=str(uuid.uuid4())
        ready={"before":{"bidTerms":r["bidTerms"]}} if r["kind"]=="bid" else {}
        res=ledger.run("reserve",dict(request=r,observed=r["expected"],ticket=ticket,**ready))
        self.assertTrue(res["proceed"])
        return ticket,res["expiresAt"]

    def test_close_expires_after_reservation_and_does_not_survive_a_rollback_of_wall_clock(self):
        self.seed();r=self.close();ticket,until=self.ticket(r)
        self.assertLessEqual(until,r["expiresAt"])
        with patch.object(book,"milliseconds",return_value=until):
            self.assertFalse(ledger.run("consume",dict(request=r,ticket=ticket)))
        with patch.object(book,"milliseconds",return_value=self.at-1000):
            self.assertFalse(ledger.run("consume",dict(request=r,ticket=ticket)))
        with patch.object(book,"milliseconds",return_value=r["expiresAt"]+1):
            self.assertIsNone(ledger.run("inspect",{"request":r})["dispatchedAt"])
            ledger.run("finish",dict(request=r,status="skipped",note="过期未交付"))

    def test_cancel_precedes_authorize_even_before_configure(self):
        ledger.run("cancel",{"request":self.req})
        self.seed()
        with self.assertRaisesRegex(ValueError,"撤"):
            ledger.run("authorize",{"request":self.req})
        with self.assertRaises(ValueError):
            ledger.run("cancel",{"request":{**self.req,"target":13001}})
        self.assertIsNone(ledger.run("inspect",{"request":self.req}))

    def test_single_action_and_typed_receipt_fence_each_other_on_entire_account(self):
        self.seed()
        manual=SimpleNamespace(session="other",account=self.aid,project="010",material=None,field="bid",key="manual-1",
                               field_label="测试出价",old="1.00",new="2.00",reason="合成")
        with closing(log.connect()) as db, db:
            sc=session.start(db,SimpleNamespace(session_id="other",anchor="测试",accounts=self.aid,time_zone="UTC",first_order_yuan=None))
            log.prepare(db,manual,sc)
        with self.assertRaisesRegex(ValueError,"未核清"):
            self.ticket(self.req)
        with closing(log.connect()) as db, db:
            log.finish(db,log.find(db,"other",manual.key),SimpleNamespace(status="skipped",note="取消"),None)
        ticket,_=self.ticket(self.req)
        with closing(log.connect()) as db, db:
            manual.key="manual-2"
            with self.assertRaisesRegex(ValueError,"未决"):
                log.prepare(db,manual,sc)
            with self.assertRaisesRegex(ValueError,"原看板"):
                log.dispatch(db,log.find(db,self.sid,self.req["key"]),"100.00")
        def commit(_):
            return ledger.run("consume",dict(request=self.req,ticket=ticket))
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(commit,[0,1])),[False,True])
        ledger.run("revoke",{"id":self.sid,"revision":1})
        with closing(log.connect()) as db, db:
            with self.assertRaisesRegex(ValueError,"未决"):
                log.prepare(db,manual,sc)
        ledger.run("finish",dict(request=self.req,status="verified",observed=self.req["target"],note="新鲜回读"))
        with closing(log.connect()) as db, db:
            self.assertTrue(log.prepare(db,manual,sc)["fresh"])

    def test_create_binds_intent_and_distinct_real_id_without_granting_new_child(self):
        self.seed()
        r=dict(self.req,kind="createPremium",intentId="intent-1",templateDigest="e"*64,expected=None,target="a"*64,
               before=dict(accountId=self.aid,projectId=self.pid,ids=["007"],readAt=self.at,complete=True))
        with self.assertRaises(ValueError):
            self.ticket(dict(r,source="auto"))
        ticket,_=self.ticket(r)
        self.assertTrue(ledger.run("consume",dict(request=r,ticket=ticket)))
        ledger.run("finish",dict(request=r,status="uncertain",note="原请求回执丢失"))
        for mutated in ({"before":{**r["before"],"ids":[]}}, {"target":"b"*64}, {"intentId":"other"}):
            with self.assertRaisesRegex(ValueError,"原键绑定"):
                ledger.run("inspect",{"request":{**r,**mutated}})
        with self.assertRaisesRegex(ValueError,"新"):
            ledger.run("finish",dict(request=r,status="verified",observed="007",createdId="007",note="旧对象"))
        got=ledger.run("finish",dict(request=r,status="verified",observed="008",createdId="008",note="唯一新对象"))
        self.assertEqual(got["receipt"]["createdId"],"008")
        self.assertEqual(ledger.run("inspect",{"request":r})["createdId"],"008")
        with self.assertRaises((ValueError,ledger.sqlite3.IntegrityError)):
            ledger.run("authorize",{"request":dict(r,key="second",proposalDigest="b"*64)})
        self.assertEqual(set(ledger.run("inventory",self.cfg)["projectLimitsFen"]),{self.pid})

    def test_bid_and_percent_use_different_units_and_child_identity_at_every_phase(self):
        self.seed()
        r=dict(self.req,kind="bid",expected=2200,target=2100,bidTerms=self.bid_terms)
        ticket,_=self.ticket(r)
        self.assertTrue(ledger.run("consume",dict(request=r,ticket=ticket)))
        self.assertEqual(ledger.run("finish",dict(request=r,status="verified",observed=2100,note="回读"))["receipt"]["observed"],"21.00")
        e=dict(accountId=self.aid,projectId=self.pid,taskId="004",observed="5",enabled=False,pricingMode="percent",
               parentBidFen=2100,rate="5",readAts=[self.at-10000,self.at],refs=["inventory:1","inventory:2"])
        p=dict(self.req,kind="premiumRate",key="rate-key",taskId=e["taskId"],assetEvidence=e,proposalDigest="a"*64,expected="5",target="12.5")
        for mutation in ({"target":"20"},{"target":"12.50"},{"materialId":"004"},{"taskId":"0040"},{"assetEvidence":dict(e,pricingMode="absolute")}):
            with self.assertRaises(ValueError):
                self.ticket({**p,**mutation})
        ticket,_=self.ticket(p)
        self.assertFalse(ledger.run("consume",dict(request={**p,"assetEvidence":dict(e,parentBidFen=2099)},ticket=ticket)))
        self.assertTrue(ledger.run("consume",dict(request=p,ticket=ticket)))
        got=ledger.run("finish",dict(request=p,status="verified",observed="12.5",note="未改开关"))["receipt"]
        self.assertEqual((got["valueUnit"],got["taskId"],got["field"]),("%","004","premium-task-percent"))
        sw=dict(self.req,kind="premiumSwitch",key="switch-key",taskId="004",proposalDigest="d"*64,expected=True,target=False,
                assetEvidence=dict(e,observed=True,enabled=True))
        ticket,_=self.ticket(sw);self.assertTrue(ledger.run("consume",dict(request=sw,ticket=ticket)))
        self.assertEqual(ledger.run("finish",dict(request=sw,status="verified",observed=False,note="回读"))["receipt"]["observed"],"off")

    def test_new_account_cannot_claim_a_cap_that_another_session_can_still_deliver(self):
        self.seed()
        # Configuration of different account workers can arrive in either order.
        other="009"
        edited=[dict(self.grants[0],accountId=other,minFen=0,maxFen=20000)]
        allocation={"totalFen":20000,"accounts":[{"accountId":other,"limitFen":20000}]}
        nxt={**self.cfg,"id":"book-02","accountId":other,"policyV1":{"extraGrants":edited,"budgetAllocation":allocation}}
        with self.assertRaisesRegex(ValueError,"额度|上限|分配"):
            ledger.run("configure",nxt)
        # After a permit was spent, revocation alone cannot release its hold.
        ticket,_=self.ticket(self.req)
        self.assertTrue(ledger.run("consume",dict(request=self.req,ticket=ticket)))
        ledger.run("revoke",{"id":self.sid,"revision":1})
        with self.assertRaisesRegex(ValueError,"额度|上限|分配"):
            ledger.run("configure",nxt)
        ledger.run("finish",dict(request=self.req,status="verified",observed=13000,note="原键回读"))
        ledger.run("configure",nxt)

    def test_readback_loses_no_click_fact_or_original_bid_terms_after_restart(self):
        self.seed()
        r=dict(self.req,kind="bid",expected=2200,target=2100,bidTerms=self.bid_terms)
        ledger.run("authorize",{"request":r});ledger.run("prepare",{"request":r})
        ticket=str(uuid.uuid4());before={"bidTerms":self.bid_terms}
        with self.assertRaises(ValueError):
            ledger.run("reserve",dict(request=r,ticket=ticket,observed=2200,before={"bidTerms":dict(before["bidTerms"],stepFen=True)}))
        out=ledger.run("reserve",dict(request=r,ticket=ticket,observed=2200,before=before))
        self.assertEqual(out["receipt"]["before"],before)
        self.assertTrue(ledger.run("consume",dict(request=r,ticket=ticket)))
        ledger.run("finish",dict(request=r,status="uncertain",clicked=False,note="已收到未点击的浏览器回执"))
        with self.assertRaises(ValueError):
            ledger.run("finish",dict(request=r,status="verified",clicked=True,observed=2100,note="矛盾回执"))
        ledger.run("finish",dict(request=r,status="verified",observed=2100,note="后续回读目标值，非本次点击"))
        row=ledger.run("inspect",{"request":r})
        self.assertIs(row["clicked"],False);self.assertEqual(row["before"],before)

    def test_bid_terms_are_mandatory_at_authorization_and_checked_again_on_ready_and_consume(self):
        self.seed()
        r=dict(self.req,kind="bid",expected=2200,target=2100)
        with self.assertRaisesRegex(ValueError,"出价"):
            ledger.run("authorize",{"request":r})
        with self.assertRaisesRegex(ValueError,"出价"):
            ledger.run("authorize",{"request":{**self.req,"bidTerms":self.bid_terms}})
        with self.assertRaisesRegex(ValueError,"观测"):
            ledger.run("authorize",{"request":{**r,"bidTerms":dict(self.bid_terms,stepFen=1)}})
        r["bidTerms"]=self.bid_terms
        ledger.run("authorize",{"request":r})
        diff=dict(self.bid_terms,pricingBasis="按点击出价")
        with self.assertRaisesRegex(ValueError,"原键绑定"):
            ledger.run("prepare",{"request":{**r,"bidTerms":diff}})
        ledger.run("prepare",{"request":r})
        q=dict(request=r,ticket=str(uuid.uuid4()),observed=r["expected"])
        for b in (None,{"bidTerms":diff},{"bidTerms":dict(self.bid_terms,optimizationGoal="注册")},
                  {"bidTerms":dict(self.bid_terms,stepFen=1)}):
            with self.assertRaisesRegex(ValueError,"出价|计价"):
                ledger.run("reserve",dict(q,before=b))
        self.assertTrue(ledger.run("reserve",dict(q,before={"bidTerms":self.bid_terms}))["proceed"])
        self.assertFalse(ledger.run("consume",dict(q,request={**r,"bidTerms":diff})))
        with closing(log.connect()) as db, db:
            db.execute("UPDATE dashboard_action_intents SET before_json=? WHERE sid=? AND action_key=?",
                       (json.dumps({"bidTerms":diff}),self.sid,r["key"]))
        self.assertFalse(ledger.run("consume",q))
        self.assertIsNone(ledger.run("inspect",{"request":r})["dispatchedAt"])

    def test_one_page_read_cannot_supply_the_authorized_terms_for_both_platform_observations(self):
        self.seed(bid_points=[None,self.bid_terms])
        r=dict(self.req,kind="bid",expected=2200,target=2100,bidTerms=self.bid_terms)
        with self.assertRaisesRegex(ValueError,"观测"):
            ledger.run("authorize",{"request":r})

    def test_issued_legacy_bid_without_original_terms_remains_read_only_and_unresolved(self):
        self.seed()
        r=dict(self.req,kind="bid",expected=2200,target=2100,bidTerms=self.bid_terms)
        t,_=self.ticket(r);self.assertTrue(ledger.run("consume",dict(request=r,ticket=t)))
        old={k:v for k,v in r.items() if k!="bidTerms"}
        with closing(log.connect()) as db, db:
            saved=json.loads(db.execute("SELECT descriptor FROM dashboard_action_intents WHERE sid=? AND action_key=?",
                                        (self.sid,r["key"])).fetchone()[0])
            del saved["bidTerms"]
            db.execute("UPDATE dashboard_action_intents SET descriptor=?,before_json=NULL WHERE sid=? AND action_key=?",
                       (ledger.grants.encode(saved),self.sid,r["key"]))
        self.assertIsNotNone(ledger.run("inspect",{"request":old})["dispatchedAt"])
        self.assertEqual(ledger.run("finish",dict(request=old,status="uncertain",note="原收据无计价口径"))["receipt"]["status"],"uncertain")
        with self.assertRaisesRegex(ValueError,"原口径|计价口径"):
            ledger.run("finish",dict(request=old,status="verified",observed=2100,note="仅有金额"))
        with self.assertRaises(ValueError):
            ledger.run("authorize",{"request":old})

    def test_first_revoke_on_m1_schema_retires_only_covered_prepared_receipts(self):
        # Reconstruct a pre-upgrade dashboard session: it has no new managed-scope row.
        with closing(log.connect()) as db,db:
            cfg=session.start(db,SimpleNamespace(session_id=self.sid,anchor="旧版",accounts=self.aid,time_zone="UTC",first_order_yuan=None))
            db.execute("INSERT INTO dashboard_config VALUES(?,2)",(self.sid,))
            log.scope(db,cfg,["project-switch:off"])
            db.execute("""INSERT INTO actions(sessionId,actionKey,accountId,projectId,materialId,field,fieldLabel,
                oldValue,newValue,reason,status,createdAt,updatedAt,browserPermit)
                VALUES(?, 'm1-key', ?, ?, '', 'project-switch','', 'on','off','合成观测','prepared',?,?,?)""",
                (self.sid,self.aid,self.pid,log.now(),log.now(),str(uuid.uuid4())))
        ledger.run("revoke",{"id":self.sid,"revision":1})
        with closing(log.connect()) as db:
            self.assertEqual(session.allowed_fields(db,cfg),["project-switch:off"])
            self.assertEqual(log.find(db,self.sid,"m1-key")["status"],"prepared")
            db.execute("UPDATE actions SET browserPermit=NULL WHERE sessionId=? AND actionKey='m1-key'",(self.sid,))
            with self.assertRaisesRegex(ValueError,"浏览器许可"):
                log.dispatch(db,log.find(db,self.sid,"m1-key"),"on")
        with self.assertRaisesRegex(ValueError,"看板"):
            log.run(log.parser().parse_args(["scope","--session",self.sid,"--allow","budget"]))
        with self.assertRaisesRegex(ValueError,"确认"):
            log.run(log.parser().parse_args(["stop-delivery","--session",self.sid,"--key","old-client"]))
        with self.assertRaisesRegex(ValueError,"授权"):
            ledger.run("close",{**self.cfg,"revision":2,"planAiMember":False})
        # A stale revoke only wrote a watermark. Replaying the authoritative, current
        # configuration must classify the old session without restoring any new grant.
        ledger.run("configure",{**self.cfg,"anchor":"旧版","timeZone":"UTC","revision":2,"policyV1":None})
        with closing(log.connect()) as db:
            owner=book.row_scope(db,self.sid)
            self.assertEqual((owner["plan_member"],owner["account_id"],owner["revision"],owner["revoked_through"]),(1,self.aid,2,1))
            self.assertEqual(session.allowed_fields(db,cfg),["project-switch:off"])
        ledger.run("revoke",{"id":self.sid,"revision":2})
        with closing(log.connect()) as db:
            self.assertEqual(session.allowed_fields(db,cfg),[])
            row=log.find(db,self.sid,"m1-key")
            self.assertEqual((row["status"],row["browserPermit"],row["dispatchedAt"]),("skipped",None,None))
        with self.assertRaises(ValueError):
            log.run(log.parser().parse_args(["scope","--session",self.sid,"--allow","project-switch"]))

    def test_first_covered_m1_revoke_needs_no_previous_revoke(self):
        with closing(log.connect()) as db,db:
            cfg=session.start(db,SimpleNamespace(session_id=self.sid,anchor="旧版",accounts=self.aid,time_zone="UTC",first_order_yuan=None))
            db.execute("INSERT INTO dashboard_config VALUES(?,1)",(self.sid,))
            log.scope(db,cfg,["project-switch:off"])
        ledger.run("revoke",{"id":self.sid,"revision":1})
        with closing(log.connect()) as db:
            self.assertEqual(session.allowed_fields(db,cfg),[])

    def test_material_supplement_can_only_speak_for_this_account_parent_child_and_platform_clock(self):
        raw={"accountId":self.aid,"day":"2026-01-03","updated":"01-03 01:05更新"}
        point={"accountId":self.aid,"projectId":self.pid,"materialId":"003","day":raw["day"],"platformTime":raw["updated"],"enabled":True}
        grant=self.grants[2]
        def values(controls, materials=()):
            r={**raw,"projects":[{"id":self.pid,"materials":list(materials),"controlMaterials":controls}]}
            return ledger.grants.raw_points(r,[grant])
        self.assertEqual(values([point]),{ledger.grants.point_key(grant):True})
        for bad in ({"accountId":"1"},{"projectId":"2"},{"day":"2026-01-04"},{"platformTime":"01-03 01:04更新"},{"enabled":1}):
            self.assertEqual(values([{**point,**bad}]),{})
        self.assertEqual(values([point,point]),{})
        self.assertEqual(values([point],[{"id":"003","switchOn":False}]),{})

    def test_material_index_keeps_full_identity_parent_scope_and_duplicate_checks(self):
        a, b, c, d = (dict(self.grants[2], **identity) for identity in (
            {"materialId": "003"}, {"materialId": "3"}, {"materialId": "004"}, {"projectId": "222"}))
        raw = {"accountId": self.aid, "day": "2026-01-03", "updated": "01-03 01:05更新"}
        supplement = dict(accountId=self.aid, projectId=self.pid, materialId="004", day=raw["day"],
                          platformTime=raw["updated"], enabled=False, enabledCount=0)
        duplicate = {"id": "003", "switchOn": True}
        raw["projects"] = [
            {"id": self.pid, "materials": [duplicate, duplicate, {"id": "3", "switchOn": False}, {"id": ["3"]}],
             "controlMaterials": [dict(supplement, materialId="003"), supplement]},
            {"id": "222", "materials": [{"id": "003", "switchOn": True}], "controlMaterials": None},
        ]
        point = ledger.grants.point_key
        self.assertEqual(ledger.grants.raw_points(raw, iter((a, b, c, d))),
                         {point(b): False, point(c) + "/enabledCount": 0, point(c): False, point(d): True})

    def test_invalid_parent_project_data_cannot_emit_dashboard_action_points(self):
        ledger.run("configure", self.cfg)
        with closing(session.open_db()) as db, db:
            cfg = session.config(db, self.sid)
            now = datetime.now(timezone.utc).astimezone(ZoneInfo(cfg["timeZone"]))
            updated = now.strftime("%m-%d %H:%M更新")
            project = dict(id=self.pid, spend=10, pay=1, impr=30, clicks=1, switchOn=True,
                           materials=[{"id": "003", "switchOn": True}])
            for suffix, other in (("duplicate", project), ("bad-type", dict(project, id=[self.pid]))):
                raw = dict(accountId=self.aid, day=now.date().isoformat(), updated=updated, capturedAt=now.isoformat(),
                           pageUpdates=[{"page": 1, "updated": updated}], projects=[project, other])
                result = session.record(db, cfg, dict(roundId=suffix, dashboardRevision=1, browserEvidenceDigest="b"*64,
                                                      reports=[raw], errors=[]))
                self.assertEqual(result["accounts"][0]["status"], "error")
                self.assertIsNone(result["dashboardEvidenceRoundId"])
                self.assertNotIn("dashboardActionPoint", result)
            raw["projects"] = [project]
            valid = session.record(db, cfg, dict(roundId="valid", dashboardRevision=1, browserEvidenceDigest="b"*64,
                                                 reports=[raw], errors=[]))
            self.assertIs(valid["dashboardActionPoint"][ledger.grants.point_key(self.grants[2])], True)

    def test_close_minimum_deadline_allows_readonly_after_revoke_and_stale_writer_cannot_grow_same_version(self):
        self.seed()
        # A caller retrying an already applied revision with different funds must see a conflict.
        gs=[dict(self.grants[0],maxFen=29000)]
        with self.assertRaisesRegex(ValueError,"同一版本|同版本"):
            ledger.run("configure",{**self.cfg,"policyV1":{"extraGrants":gs,"budgetAllocation":{"totalFen":29000,
                "accounts":[{"accountId":self.aid,"limitFen":29000}]}}})
        r=self.close();ticket,until=self.ticket(r)
        with patch.object(book,"milliseconds",return_value=until+1):
            self.assertFalse(ledger.run("consume",dict(request=r,ticket=ticket)))
        ledger.run("revoke",{"id":self.sid,"revision":2,"closeId":r["closeId"]})
        row=ledger.run("inspect",{"request":{**r,"expected":None}})
        self.assertIsNone(row["dispatchedAt"])

    def test_frozen_inventory_revision_is_checked_on_sync_consumption_and_settlement(self):
        self.seed()
        scope={"closeId":"batch-01","accountId":self.aid,"projectIds":[self.pid],"inventoryRevision":1,
               "revision":2,"expiresAt":self.at+20000}
        with self.assertRaisesRegex(ValueError,"清单版本"):
            ledger.run("close",{**self.cfg,"revision":2,"closeGrant":dict(scope,inventoryRevision=2)})
        r=self.close();t,_=self.ticket(r)
        with closing(log.connect()) as db,db:
            db.execute("UPDATE delivery_inventory SET revision=revision+1 WHERE session_id=?",(self.sid,))
            conf=session.config(db,self.sid)
            with self.assertRaisesRegex(ValueError,"清单版本"):
                ledger.live_inventory.capture_readback(db,conf,self.aid,dict(accountId=self.aid,revision=2,complete=True,
                    projects=[{"id":self.pid,"switch":"off"}],evidence="两遍全量回读",capturedAt=log.now()))
        self.assertFalse(ledger.run("consume",dict(request=r,ticket=t)))

    def test_read_only_batch_can_start_after_expiry_and_recover_saved_settlement(self):
        self.seed(); grant=dict(closeId="expired",accountId=self.aid,projectIds=[self.pid],revision=2,inventoryRevision=1,expiresAt=self.at-100)
        req={**self.cfg,"revision":2,"closeGrant":grant}
        with patch.dict(os.environ,{"AI_OCEAN_PLAN_SHUTDOWN":"0"}):
            self.assertEqual(ledger.run("close-readonly",req)["revision"],1)
        with closing(log.connect()) as db,db:
            cfg=session.config(db,self.sid);self.assertEqual(session.allowed_fields(db,cfg),[])
            self.assertTrue(ledger.live_inventory.stopping(db,self.sid))
            proof=ledger.live_inventory.capture_readback(db,cfg,self.aid,dict(accountId=self.aid,revision=1,complete=True,
                projects=[{"id":self.pid,"switch":"off"}],evidence="全部目标的独立回读",capturedAt=log.now()))
            self.assertTrue(proof["platformStopVerified"])
        ledger.run("end",dict(id=self.sid,outcome="verified_stopped"))
        saved=ledger.run("close-readonly",req)
        self.assertEqual(saved["outcome"],"verified_stopped");self.assertTrue(saved["platformStopVerified"])
        with self.assertRaisesRegex(ValueError,"户"):
            ledger.run("close-readonly",{**req,"accountId":"009"})

    def test_only_dashboard_members_require_ready_browser_before_issuing_project_switch(self):
        for sid,member in (("member",True),("independent",False)):
            with self.subTest(sid=sid):
                cfg={**self.cfg,"id":sid,"projectIds":[self.pid],"automaticProjectIds":[self.pid],"allowPause":True,
                     "policyV1":None,"planAiMember":member}
                ledger.run("configure",cfg)
                with closing(log.connect()) as db,db:
                    sc=session.config(db,sid); now=datetime.now(timezone.utc)
                    for i in (1,2):
                        action_fixture.observation(db,sc,{self.aid:[{"id":self.pid}]},"r"+str(i),now-timedelta(minutes=3-i),i)
                args=["--session",sid,"--key","op1","--account",self.aid,"--project",self.pid,"--field","project-switch"]
                log.run(log.parser().parse_args(["prepare",*args,"--old","on","--new","off","--reason","合成","--round","r2"]))
                args=["dispatch",*args,"--observed","on"]
                if member:
                    with self.assertRaisesRegex(ValueError,"浏览器"):
                        log.run(log.parser().parse_args(args))
                    self.assertTrue(log.run(log.parser().parse_args([*args,"--browser-permit",str(uuid.uuid4())]))["proceed"])
                    ledger.run("revoke",{"id":sid,"revision":1})
                else:
                    self.assertTrue(log.run(log.parser().parse_args(args))["proceed"])
                ledger.run("end",dict(id=sid,outcome="handed_off",reason="离线交接"))

    def test_verified_absence_only_settles_creation_after_definitive_no_click(self):
        self.seed()
        r=dict(self.req,kind="createPremium",intentId="intent-absence",templateDigest="e"*64,expected=None,target="a"*64,
               before=dict(accountId=self.aid,projectId=self.pid,ids=[],readAt=self.at,complete=True))
        ticket,_=self.ticket(r)
        self.assertTrue(ledger.run("consume",dict(request=r,ticket=ticket)))
        def finish(**facts):
            return ledger.run("finish",dict(request=r,status="skipped",observed=None,note="独立前后清单比对",**facts))
        with self.assertRaises(ValueError):
            finish(absenceVerified=True)
        with self.assertRaises(ValueError):
            finish(clicked=False)
        self.assertEqual(finish(absenceVerified=True,clicked=False)["receipt"]["status"],"skipped")

    def test_a_confirmed_duplicate_survives_restart_and_cannot_become_a_different_new_creation(self):
        self.seed()
        r=dict(self.req,kind="createPremium",intentId="duplicate-01",templateDigest="e"*64,expected=None,target="a"*64,
               before=dict(accountId=self.aid,projectId=self.pid,ids=["72"],readAt=self.at,complete=True))
        ticket,_=self.ticket(r);self.assertTrue(ledger.run("consume",dict(request=r,ticket=ticket)))
        ledger.run("finish",dict(request=r,status="uncertain",clicked=True,duplicateId="72",note="平台判重"))
        row=ledger.run("inspect",{"request":r})
        self.assertTrue(row["duplicateDetected"]);self.assertEqual(row["duplicateId"],"72")
        with self.assertRaisesRegex(ValueError,"判重"):
            ledger.run("finish",dict(request=r,status="uncertain",duplicateId="73",note="矛盾判重回执"))
        with self.assertRaisesRegex(ValueError,"判重"):
            ledger.run("finish",dict(request=r,status="verified",observed="73",createdId="73",note="后来出现相同设置"))
        with self.assertRaisesRegex(ValueError,"判重"):
            ledger.run("finish",dict(request=r,status="uncertain",observed="73",createdId="73",note="不得登记为新任务"))
        self.assertIsNone(ledger.run("inspect",{"request":r}).get("createdId"))
        settled=ledger.run("finish",dict(request=r,status="skipped",observed=None,absenceVerified=True,note="独立全量无新增且已定位原任务"))
        self.assertEqual((settled["receipt"]["status"],settled["receipt"]["duplicateId"]),("skipped","72"))

    def test_additional_material_checks_freeze_last_video_confirmation_and_restoration_cause(self):
        self.seed(material_count=1)
        r=dict(self.req,kind="materialSwitch",materialId="003",expected=True,target=False)
        e=dict(kind=r["kind"],accountId=self.aid,projectId=self.pid,materialId="003",name="合成视频",observed=True,
               enabledCount=1,status=None,stopReason=None)
        with self.assertRaisesRegex(ValueError,"素材"):
            ledger.run("authorize",{"request":r})
        with self.assertRaisesRegex(ValueError,"最后"):
            ledger.run("authorize",{"request":{**r,"source":"auto","assetEvidence":{**e,"enabledCount":2}}})
        with self.assertRaisesRegex(ValueError,"最后"):
            ledger.run("authorize",{"request":{**r,"assetEvidence":e}})
        with self.assertRaisesRegex(ValueError,"最后"):
            ledger.run("authorize",{"request":{**r,"source":"auto","assetEvidence":e,"lastMaterialDigest":r["proposalDigest"]}})
        fresh={**r,"assetEvidence":e,"lastMaterialDigest":r["proposalDigest"]}
        t,_=self.ticket(fresh)
        self.assertFalse(ledger.run("consume",dict(request={**fresh,"assetEvidence":{**e,"name":"另一个视频"}},ticket=t)))
        self.assertTrue(ledger.run("consume",dict(request=fresh,ticket=t)))
        ledger.run("finish",dict(request=fresh,status="verified",observed=False,clicked=True,note="独立回读"))
        with self.assertRaisesRegex(ValueError,"同轮"):
            ledger.run("authorize",{"request":{**fresh,"key":"second","proposalDigest":"d"*64,"lastMaterialDigest":"d"*64}})
        with self.assertRaisesRegex(ValueError,"原因"):
            ledger.grants.request({**r,"expected":False,"target":True,"assetEvidence":{**e,"observed":False}})

    def test_money_evidence_never_rounds_ambiguous_js_numbers_and_keeps_exact_unit(self):
        g=self.grants[0]
        def observe(v):
            return ledger.grants.raw_points({"projects":[{"id":self.pid,"budget":v}]},[g])
        self.assertEqual(observe(2**46),{})
        self.assertEqual(observe("70,368,744,177,664.01 元"),{ledger.grants.point_key(g):7036874417766401})
        for bad in ("1,00.00 元", "10.001 元", "99.00 元/天", True):
            self.assertEqual(observe(bad),{})
