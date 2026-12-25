import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo


CLI = Path(__file__).resolve().parents[1] / "scripts" / "session.py"
A, B = "0001", "0002"
sys.path.insert(0, str(CLI.parent))
import session as live_session


def project(pid, spend, pay, impr=1000, clicks=20):
    return {"id": pid, "name": "计划" + pid, "spend": spend, "pay": pay, "impr": impr,
            "clicks": clicks, "switchOn": True, "materials": []}


def report(aid, minute, projects, day="2025-06-25"):
    stamp = f"13:{minute:02d}"
    updated = f"{day[5:]} {stamp}更新"
    return {"accountId": aid, "capturedAt": f"{day}T{stamp}:45+08:00",
            "day": day, "updated": updated, "projects": projects, "pageUpdates": [{"page": 1, "updated": updated}]}


def timed_report(aid, at, projects, *, lag=timedelta(seconds=1)):
    updated = at.strftime("%m-%d %H:%M更新")
    return {"accountId": aid, "day": at.date().isoformat(), "updated": updated, "projects": projects,
            "pageUpdates": [{"page": 1, "updated": updated}], "capturedAt": (at + lag).isoformat()}


def clock_for_today():
    # Keep both synthetic platform minutes on one civil day, even when CI runs near UTC midnight.
    now = datetime.now(timezone.utc)
    zone = ZoneInfo("UTC" if now.hour > 0 else "Asia/Taipei")
    return now.astimezone(zone).replace(second=0, microsecond=0), zone.key


class SessionWorkflow(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.env = dict(os.environ, CODEX_HOME=self.home.name, PYTHONDONTWRITEBYTECODE="1")

    def call(self, *args, data=None, success=True, script=CLI):
        result = subprocess.run([sys.executable, str(script), *args], text=True, capture_output=True,
                                input=json.dumps(data) if data is not None else None,
                                env=self.env, timeout=8)
        self.assertEqual(result.returncode, 0 if success else 1, result.stderr)
        return json.loads(result.stdout if success else result.stderr)

    def begin(self, accounts=A, *extra):
        return self.call("start", "--anchor", "测试主播", "--accounts", accounts, "--session-id", "show", *extra)

    def action(self, command, *args):
        return self.call(command, "--session", "show", *args, script=CLI.with_name("action_log.py"))

    def take(self, key, reports, errors=None, **kwargs):
        return self.call("record", "--session", "show",
                         data={"roundId": key, "reports": reports, "errors": errors or []}, **kwargs)

    def test_start_set_targets_and_end(self):
        cfg = self.begin("0001、 0002，0001\n0002")
        self.assertEqual([A, B], cfg["accountIds"])
        self.assertIsNone(cfg["firstOrderYuan"])
        self.assertEqual(cfg, self.begin("0001 0002"))
        cfg = self.call("set-targets", "--session", "show", "--first-order-yuan", "1000.50")
        self.assertEqual(1000.5, cfg["firstOrderYuan"])
        self.assertNotIn("targetOrders", cfg)
        self.assertNotIn("spendLimit", cfg)
        self.call("set-targets", "--session", "show", "--first-order-yuan", "-1", success=False)
        self.assertEqual(1000.5, self.call("get", "--session", "show")["firstOrderYuan"])
        self.assertFalse(self.call("end", "--session", "show")["active"])
        self.take("after", [], success=False)

    def test_invalid_project_or_error_packet_cannot_establish_an_account_baseline(self):
        self.begin(A + "," + B)
        good = report(A, 0, [project("1", 10, 0)])
        for key, reports, errors in (
            ("invalid-id", [good, report(B, 0, [project(" 2 ", 15, 0)])], []),
            ("failed-read", [good], [report(B, 0, [project("2", 15, 0)])]),
        ):
            result = self.take(key, reports, errors)
            self.assertEqual([row["status"] for row in result["accounts"]], ["waiting_baseline", "error"])
            self.assertIsNone(result["dayTotals"]["spendYuan"])
            self.assertFalse(result["decisionReady"])

    def test_autopilot_allows_separate_project_decisions_across_selected_accounts(self):
        now, zone = clock_for_today()
        started = self.begin(A + "," + B, "--autopilot", "--time-zone", zone)
        for account in (A, B):
            self.call("inventory", "--session", "show", "--account", account, data={
                "projects": [{"id": pid, "budget": {"min": "0", "max": "500"},
                              "bid": {"min": "0", "max": "100"}} for pid in ("110", "120")],
                "evidence": "合成全量盘点"})
        for key, minutes in (("base", 2), ("latest", 1)):
            reports = []
            for aid in (A, B):
                projects = [project("110", 20-minutes, 1), project("120", 20-minutes, 1)]
                if aid == B:
                    projects[0]["materials"] = [{"id": "1234", "name": "测试素材", "spend": 10,
                                                  "pay": 1, "impr": 100, "clicks": 2, "switchOn": True}]
                reports.append(timed_report(aid, now - timedelta(minutes=minutes), projects))
            self.take(key, reports)
        self.assertEqual(started["allowedFields"], ["bid", "budget", "material-switch", "project-switch"])
        self.assertEqual(self.action("scope")["allowedFields"], started["allowedFields"])
        decisions = [
            (A, "110", "budget", "300", "400", ["--field-label", "项目日预算（元）"]),
            (A, "120", "project-switch", "on", "off", []),
            (B, "110", "material-switch", "on", "off", ["--material", "1234"]),
            (B, "120", "bid", "45", "48", ["--field-label", "目标转化出价（元）"]),
        ]
        for account, project_id, field, old, target, details in decisions:
            key = f"round-1/{account}/{project_id}/{field}"
            self.action("prepare", "--key", key, "--round", "latest", "--account", account, "--project", project_id,
                        "--field", field, "--old", old, "--new", target, "--reason", "依据该广告本轮回传", *details)
            observed_target = ["--account", account, "--project", project_id, "--field", field]
            if field == "material-switch":
                observed_target.extend(details)
            self.assertTrue(self.action("dispatch", "--key", key, *observed_target, "--observed", old)["proceed"])
            receipt = self.action("finish", "--key", key, *observed_target, "--status", "verified",
                                  "--observed", target)["receipt"]
            self.assertEqual((account, project_id, field, "verified"),
                             (receipt["accountId"], receipt["projectId"], receipt["field"], receipt["status"]))
        self.assertEqual(self.action("list", "--open")["receipts"], [])
        self.assertTrue(self.call("latest", "--session", "show")["decisionReady"])
        self.action("stop-delivery", "--key", "close-show")
        latest = self.call("latest", "--session", "show")
        self.assertTrue(latest["stopping"])
        self.assertFalse(latest["decisionReady"])
        self.assertFalse(latest["recentDecisionReady"])

    def test_start_replay_preserves_scope_changes_and_ended_state(self):
        self.begin(A, "--autopilot")
        self.action("scope", "--allow", "budget")
        self.assertEqual(self.begin(A, "--autopilot")["allowedFields"], ["budget"])
        self.action("scope", "--allow")
        self.assertEqual(self.begin(A, "--autopilot")["allowedFields"], [])
        self.call("end", "--session", "show", "--outcome", "handed_off", "--reason", "人工接手演示")
        closed = self.begin(A, "--autopilot")
        self.assertFalse(closed["active"])
        self.assertEqual(closed["allowedFields"], [])

    def test_active_read_only_session_can_change_scope_without_resetting_its_rounds(self):
        self.assertEqual(self.begin()["allowedFields"], [])
        self.take("baseline", [report(A, 0, [project("12", 10, 0)])])
        self.assertEqual(self.begin(A, "--autopilot")["allowedFields"], [])
        fields = ["bid", "budget", "material-switch", "project-switch"]
        self.assertEqual(self.action("scope", "--allow", *fields)["allowedFields"], fields)
        current = self.take("after", [report(A, 5, [project("12", 90, 1)])])
        self.assertEqual(80, current["totals"]["costPerOrderYuan"])

    def test_failed_autopilot_initialization_rolls_back_the_new_session(self):
        self.call("start", "--anchor", "档案", "--accounts", A, "--session-id", "existing")
        path = Path(self.home.name) / "oceanengine-ad-monitor-public" / "0.2e" / "sessions.sqlite3"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("""CREATE TRIGGER fail_grant BEFORE INSERT ON action_scope WHEN new.field='bid'
                          BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END""")
        failure = self.call("start", "--anchor", "测试主播", "--accounts", A, "--session-id", "show",
                            "--autopilot", success=False)
        self.assertIn("模拟写入失败", failure["error"])
        with closing(sqlite3.connect(path)) as db:
            self.assertIsNone(db.execute("SELECT id FROM sessions WHERE id='show'").fetchone())
            self.assertIsNone(db.execute("SELECT field FROM action_scope WHERE sessionId='show'").fetchone())

    def test_profiles_read_only_include_distinct_previous_account_groups(self):
        self.assertEqual(self.call("profiles"), {"profiles": []})
        self.assertEqual(list(Path(self.home.name).iterdir()), [])
        for key, anchor, ids in [("first", "A主播", f"{A},{B}"), ("second", "A主播", f"{B},{A}"),
                                 ("third", "A主播", B), ("fourth", "B主播", A)]:
            self.call("start", "--session-id", key, "--anchor", anchor, "--accounts", ids, "--autopilot")
            self.call("end", "--session", key, "--outcome", "handed_off", "--reason", "人工接手演示")
        a_groups = [{"anchor": "A主播", "accountIds": [A, B]}, {"anchor": "A主播", "accountIds": [B]}]
        self.assertEqual(self.call("profiles", "--anchor", "A主播")["profiles"], a_groups)
        self.assertEqual(self.call("profiles")["profiles"], [*a_groups, {"anchor": "B主播", "accountIds": [A]}])
        self.assertEqual(self.call("profiles", "--anchor", "未登记主播"), {"profiles": []})

    def test_legacy_session_and_round_keep_actual_orders_and_first_order_limit(self):
        path = Path(self.home.name) / "oceanengine-ad-monitor-public" / "0.2e" / "sessions.sqlite3"
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("""CREATE TABLE sessions (
                id TEXT PRIMARY KEY, anchor TEXT NOT NULL, accounts TEXT NOT NULL, zone TEXT NOT NULL,
                target_orders INTEGER, first_cents INTEGER, active INTEGER NOT NULL DEFAULT 1)""")
            db.execute("INSERT INTO sessions(id,anchor,accounts,zone,target_orders,first_cents) VALUES(?,?,?,?,?,?)",
                       ("show", "测试主播", json.dumps([A]), "Asia/Taipei", 15, 85050))

        cfg = self.begin(A, "--first-order-yuan", "850.50")
        self.assertNotIn("targetOrders", cfg)
        self.take("baseline", [report(A, 0, [])])
        rows = [report(A, 5, [project("9", 80, 2)])]
        historical = self.take("paid", rows)
        historical["targetOrders"] = 15
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE rounds SET result=? WHERE session_id=? AND round_id=?",
                       (json.dumps(historical), "show", "paid"))

        latest = self.call("latest", "--session", "show")
        replay = self.take("paid", rows)
        self.assertTrue(replay["replayed"])
        for snapshot in (latest, replay):
            self.assertNotIn("targetOrders", snapshot)
            self.assertEqual(850.5, snapshot["firstOrderYuan"])
            self.assertEqual(2, snapshot["totals"]["orders"])
            self.assertEqual(40, snapshot["totals"]["costPerOrderYuan"])

    def test_dual_account_weighted_cost_interval_and_first_paid_observation(self):
        self.begin(A + "," + B)
        first = self.take("first", [report(A, 0, [project("9", 20, 0)]),
                                    report(B, 0, [project("9", 100, 4)])])
        self.assertEqual(4, first["dayTotals"]["orders"])
        self.assertEqual(30, first["dayTotals"]["costPerOrderYuan"])
        self.assertIsNone(first["totals"]["orders"])
        self.assertFalse(first["decisionReady"])
        success = self.take("second", [report(A, 5, [project("9", 200, 1, 1050, 22)]),
                                       report(B, 5, [project("9", 170, 7, 1070, 30)])])
        self.assertFalse(success["decisionReady"])
        self.assertFalse(success["recentDecisionReady"])
        self.assertEqual((4, 62.5, 250, 50), (success["totals"]["orders"], success["totals"]["costPerOrderYuan"],
                                             success["totals"]["spendYuan"], success["recent"]["spendPerMinute"]))
        ad = success["accounts"][0]["projects"][0]
        self.assertEqual(4, ad["recent"]["ctrPct"])
        self.assertEqual((20, 200), (ad["firstOrder"]["previousObservedDaySpendYuan"], ad["firstOrder"]["firstSeenDaySpendYuan"]))
        self.assertEqual("already_paid_at_baseline", first["accounts"][1]["projects"][0]["firstOrder"]["status"])
        second_ad = success["accounts"][1]["projects"][0]["firstOrder"]
        self.assertEqual(("observed_after_baseline_orders", 4, 3),
                         (second_ad["status"], second_ad["baselineDayOrders"], second_ad["ordersReportedInInterval"]))
        self.assertEqual(62.5, self.call("latest", "--session", "show")["totals"]["costPerOrderYuan"])

    def test_empty_list_zero_orders_new_project_and_round_idempotency(self):
        self.begin()
        self.take("r0", [report(A, 0, [])])
        zero = self.take("r1", [report(A, 1, [project("123", 10.01, 0)])])
        self.assertEqual(0, zero["totals"]["orders"])
        self.assertIsNone(zero["totals"]["costPerOrderYuan"])
        self.assertEqual(10.01, zero["accounts"][0]["projects"][0]["totals"]["spendYuan"])
        timed = report(A, 2, [project("123", 10.03, 2)])
        paid = self.take("r2", [timed])
        self.assertEqual(5.02, paid["totals"]["costPerOrderYuan"])
        self.assertEqual(.01, paid["recent"]["costPerOrderYuan"])
        replay = self.take("r2", [timed])
        self.assertEqual(paid["totals"], replay["totals"])
        self.assertTrue(replay["replayed"])
        self.assertFalse(replay["decisionReady"])
        self.take("r2", [report(A, 3, [])], success=False)
        repeated = self.take("r3", [timed])
        self.assertEqual(2, repeated["totals"]["orders"])
        self.assertIsNone(repeated["recent"]["orders"])
        self.assertFalse(repeated["decisionReady"])
        contradictory = self.take("r4", [report(A, 2, [project("123", 12.00, 3)])])
        self.assertEqual("timestamp_conflict", contradictory["accounts"][0]["status"])
        self.assertIsNone(contradictory["totals"]["orders"])
        next_ = self.take("r5", [report(A, 3, [project("123", 14.03, 3)])])
        self.assertEqual((4, 1), (next_["recent"]["spendYuan"], next_["recent"]["orders"]))

    def test_partial_round_starts_common_baseline_and_recovers_next_gap(self):
        self.begin(A + "," + B)
        fail = [{"accountId": B, "error": "读数超时"}]
        one = self.take("one", [report(A, 1, [project("1", 50, 1)])], fail)
        self.assertIsNone(one["dayTotals"]["spendYuan"])
        self.assertEqual("waiting_baseline", one["accounts"][0]["status"])
        two = self.take("two", [report(A, 2, [project("1", 53, 1)]), report(B, 2, [])])
        self.assertEqual("baseline", two["accounts"][0]["status"])
        three = self.take("three", [report(A, 3, [project("1", 63, 2)])], fail)
        self.assertIsNone(three["totals"]["orders"])
        self.assertEqual(1, three["accounts"][0]["totals"]["orders"])
        four = self.take("four", [report(A, 4, [project("1", 73, 3)]), report(B, 4, [project("2", 8, 1)])])
        self.assertEqual((28, 3), (four["totals"]["spendYuan"], four["totals"]["orders"]))
        self.assertEqual(14, four["recent"]["spendPerMinute"])
        self.assertEqual("sumOfOverlappingAccountRates", four["recent"]["rateMethod"])
        self.assertIsNone(four["recent"]["orders"])
        self.assertIsNone(four["recent"]["spendYuan"])
        self.assertIsNone(four["recent"]["costPerOrderYuan"])
        self.assertFalse(four["recentDecisionReady"])
        self.assertFalse(four["decisionReady"])
        sync = self.take("sync", [report(A, 5, [project("1", 83, 4)]), report(B, 5, [project("2", 18, 2)])])
        self.assertFalse(sync["recentDecisionReady"])
        self.assertEqual(10, sync["recent"]["costPerOrderYuan"])

    def test_out_of_order_cross_day_and_counter_revisions(self):
        self.begin()
        self.take("base", [report(A, 2, [project("1", 70, 2)])])
        old = self.take("older", [report(A, 0, [project("1", 22, 0)])])
        self.assertEqual("out_of_order", old["accounts"][0]["status"])
        back = self.take("recover", [report(A, 4, [project("1", 80, 3)])])
        self.assertEqual(10, back["recent"]["spendYuan"])
        drop = self.take("drop", [report(A, 5, [])])
        self.assertFalse(drop["decisionReady"])
        self.assertIsNone(drop["totals"]["orders"])
        next_day = "2025-06-26"
        overnight = self.take("midnight", [report(A, 1, [project("1", 2, 0)], next_day)])
        self.assertEqual("discontinuity", overnight["accounts"][0]["status"])
        self.assertIsNone(overnight["recent"]["spendPerMinute"])
        next_ = self.take("next", [report(A, 2, [project("1", 5, 1)], next_day)])
        self.assertEqual(3, next_["recent"]["costPerOrderYuan"])
        self.assertIsNone(next_["totals"]["orders"])
        self.assertEqual(1, next_["dayTotals"]["orders"])
        self.assertFalse(next_["decisionReady"])
        self.assertFalse(next_["recentDecisionReady"])

    def test_first_paid_after_takeover_retains_existing_orders_and_cost_range(self):
        self.begin()
        self.take("baseline", [report(A, 0, [project("1", 380, 2)])])
        self.take("continued-spend", [report(A, 1, [project("1", 390, 2)])])
        first = self.take("paid", [report(A, 2, [project("1", 405, 3), project("2", 8, 1)])])
        old_ad, new_ad = [p["firstOrder"] for p in first["accounts"][0]["projects"]]
        self.assertEqual(("sinceTakeover", 2, 1, 10, 25),
                         (old_ad["scope"], old_ad["baselineDayOrders"], old_ad["ordersReportedInInterval"],
                          old_ad["previousObservedSinceTakeoverSpendYuan"], old_ad["firstSeenSinceTakeoverSpendYuan"]))
        self.assertEqual((390, 405), (old_ad["previousObservedDaySpendYuan"], old_ad["firstSeenDaySpendYuan"]))
        self.assertEqual((False, "first_seen_with_orders", 0, 8),
                         (new_ad["baselineHadRow"], new_ad["status"], new_ad["previousObservedSinceTakeoverSpendYuan"],
                          new_ad["firstSeenSinceTakeoverSpendYuan"]))
        self.assertIsNone(new_ad["previousObservedDaySpendYuan"])
        self.assertIsNone(new_ad["baselineDayOrders"])
        more = self.take("more", [report(A, 3, [project("1", 505, 4), project("2", 11, 2)])])
        self.assertEqual(old_ad, more["accounts"][0]["projects"][0]["firstOrder"])
        self.call("end", "--session", "show")
        self.assertFalse(self.call("latest", "--session", "show")["decisionReady"])

    def test_managed_evidence_requires_latest_scoped_project_and_fresh_independent_pages(self):
        now, zone = clock_for_today()
        self.begin(A, "--time-zone", zone)
        base = timed_report(A, now-timedelta(minutes=2), [project("9", 10, 0)])
        current = timed_report(A, now-timedelta(minutes=1), [project("9", 20, 0), project("10", 5, 1)])
        self.take("a", [base])
        valid = self.take("b", [current])
        self.assertTrue(valid["decisionReady"])
        self.assertTrue(self.call("latest", "--session", "show")["decisionReady"])
        db_path = Path(self.home.name) / "oceanengine-ad-monitor-public/0.2e/sessions.sqlite3"
        with closing(sqlite3.connect(db_path)) as db:
            db.row_factory = sqlite3.Row
            evidence = live_session.require_decision_evidence
            self.assertEqual(evidence(db, "show", A, "9", "b", now=now)["id"], "9")
            self.assertEqual(evidence(db, "show", A, "9", "b", now=now+timedelta(minutes=5))["id"], "9")
            for aid, pid, key, clock in [(A,"10","b",now), (B,"9","b",now), (A,"8","b",now), (A,"9","a",now),
                                          (A,"9","b",now+timedelta(minutes=5, microseconds=1))]:
                with self.assertRaises(ValueError):
                    evidence(db, "show", aid, pid, key, now=clock)
            saved = json.loads(db.execute("SELECT result FROM rounds WHERE round_id='b'").fetchone()[0])
            # Pre-upgrade summaries may contain a true decisionReady but no clock provenance.
            del saved["accounts"][0]["decisionWindow"]
            db.execute("UPDATE rounds SET result=? WHERE round_id='b'", (json.dumps(saved),))
            with self.assertRaises(ValueError):
                evidence(db, "show", A, "9", "b", now=now)
            db.commit()
        self.assertFalse(self.call("latest", "--session", "show")["decisionReady"])

    def test_project_only_evidence_can_use_its_own_fresh_window(self):
        now, zone = clock_for_today()
        self.begin(A + "," + B, "--time-zone", zone)
        self.take("a", [timed_report(A, now-timedelta(minutes=4), [project("9", 10, 0)]),
                        timed_report(B, now-timedelta(minutes=3), [project("8", 10, 1)])])
        latest = self.take("b", [timed_report(A, now-timedelta(minutes=2), [project("9", 20, 0)]),
                                 timed_report(B, now-timedelta(minutes=1), [project("8", 18, 2)])])
        self.assertFalse(latest["decisionReady"])
        path = Path(self.home.name) / "oceanengine-ad-monitor-public/0.2e/sessions.sqlite3"
        with closing(sqlite3.connect(path)) as db:
            db.row_factory = sqlite3.Row
            evidence = live_session.require_decision_evidence
            with self.assertRaises(ValueError):
                evidence(db, "show", A, "9", "b", now=now)
            self.assertEqual(evidence(db, "show", A, "9", "b", basis="project", now=now)["id"], "9")
            with self.assertRaises(ValueError):
                evidence(db, "show", A, "9", "b", basis="project", now=now+timedelta(minutes=6))

    def test_stale_mixed_and_unmarked_snapshots_keep_metrics_without_authorizing_actions(self):
        self.begin()
        for i in (0, 1):
            data = report(A, i, [project("9", 10+i, 0)])
            data["capturedAt"] = data["capturedAt"].replace("T13:", "T21:")
            late = self.take(str(i), [data])
        self.assertFalse(late["decisionReady"])
        self.assertEqual(11, late["dayTotals"]["spendYuan"])
        self.assertTrue(any("6 分钟" in issue for issue in late["issues"]))
        mixed = report(A, 2, [project("9", 12, 0)])
        mixed["pageUpdates"].append({"page": 2, "updated": None})
        failed = self.take("mixed", [mixed])
        self.assertFalse(failed["decisionReady"])
        self.assertEqual("unverified", failed["accounts"][0]["status"])
        self.assertEqual(12, failed["accounts"][0]["dayTotals"]["spendYuan"])
        historical = report(A, 3, [project("9", 13, 0)])
        del historical["pageUpdates"]
        old = self.take("historical", [historical])
        self.assertEqual(13, old["accounts"][0]["dayTotals"]["spendYuan"])
        self.assertFalse(old["decisionReady"])

    def test_mixed_page_breaks_evidence_continuity_and_future_samples_do_not_displace_state(self):
        now, zone = clock_for_today()
        self.begin(A, "--time-zone", zone)
        def sample(label, age, *, mixed=False):
            r = timed_report(A, now-timedelta(minutes=age), [project("8", 20-age, 0)])
            if mixed:
                r["pageUpdates"].append({"page": 2, "updated": None})
            return self.take(label, [r])
        sample("base", 5)
        sample("mixed", 4, mixed=True)
        self.assertFalse(sample("first-after-gap", 3)["decisionReady"])
        self.assertTrue(sample("second-after-gap", 2)["decisionReady"])
        future = sample("future", -10)
        self.assertEqual(future["accounts"][0]["status"], "unverified")
        self.assertFalse(future["decisionReady"])
        self.assertEqual(sample("resumed", 1)["accounts"][0]["status"], "ok")

    def test_unverified_input_keeps_raw_day_only_and_rejects_foreign_account(self):
        self.begin()
        unverified = report(A, 0, [project("9", 4, 1)])
        unverified["updated"] = None
        unverified.pop("capturedAt")
        result = self.take("missing", [unverified])
        self.assertEqual(("unverified", 4), (result["accounts"][0]["status"],
                                            result["accounts"][0]["dayTotals"]["spendYuan"]))
        self.assertIsNone(result["totals"]["orders"])
        # This timestamp overflows the local calendar when converted to Asia/Shanghai.
        unverified["capturedAt"] = "9999-12-31T23:59:45+00:00"
        result = self.take("calendar-overflow", [unverified])
        self.assertEqual(result["accounts"][0]["status"], "unverified")
        self.assertFalse(result["decisionReady"])
        self.take("wrong", [report(B, 2, [])], success=False)
        self.take("duplicate", [report(A, 2, []), report(A, 2, [])], success=False)
        invalid = self.take("badmetrics", [report(A, 2, [project("1", 5, 1), project("1", 5, 1)])])
        self.assertEqual("error", invalid["accounts"][0]["status"])

    def test_concurrent_retry_records_only_one_delta(self):
        now, zone = clock_for_today()
        self.begin(A, "--time-zone", zone)
        self.take("base", [timed_report(A, now-timedelta(minutes=3), [project("1", 0.1, 0)])])
        rows = [timed_report(A, now-timedelta(minutes=2), [project("1", 40, 2)])]
        with ThreadPoolExecutor(max_workers=2) as workers:
            outputs = list(workers.map(lambda _: self.take("same-round", rows), range(2)))
        self.assertEqual(1, sum(row["decisionReady"] for row in outputs))
        self.assertEqual(1, sum(bool(row.get("replayed")) for row in outputs))
        for output in outputs:
            self.assertEqual(2, output["totals"]["orders"])
        later = self.take("later", [timed_report(A, now-timedelta(minutes=1), [project("1", 55, 3)])])
        self.assertEqual((1, 15), (later["recent"]["orders"], later["recent"]["costPerOrderYuan"]))


if __name__ == "__main__":
    unittest.main()
