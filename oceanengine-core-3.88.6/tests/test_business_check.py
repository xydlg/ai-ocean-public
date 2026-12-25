import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import business_check as check


NOW = check.stamp("2026-12-16T12:00:00+08:00")
SAVED = "2026-12-16T08:00:00+08:00"
DAY = "2026-12-15"
PRIVATE = "不可出现在输出的内容"
ACCOUNT = "1234567890123456789"


def write(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def sha(data, **options):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, **options).encode()).hexdigest()


class BusinessChecks(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.db = self.root / "var/lib/ads-daily/reports.sqlite3"
        self.db.parent.mkdir(parents=True)
        self.conn = sqlite3.connect(self.db)
        self.addCleanup(self.conn.close)
        self.conn.executescript("""
            CREATE TABLE days (business TEXT, day TEXT, payload TEXT);
            CREATE TABLE pending (business TEXT, day TEXT);
            CREATE TABLE orgbravo_standard_days (day TEXT, payload TEXT);
            CREATE TABLE orgbravo_roster_changes (version INTEGER, account_id TEXT, effective_from TEXT, name TEXT);
        """)
        self.batch = {"reports": [], "deferred": []}
        self.receipts = {}
        self.reports = {}
        for business in check.BUSINESSES:
            write(self.root / "etc/ads-daily" / (business + "-accounts.json"), [{"id": ACCOUNT, "name": PRIVATE}])
            base = dict(business=business, date=DAY, status="ready", updatedAt=SAVED, rowCount=1)
            ids = dict(id=ACCOUNT, status="ready", rowCount=1)
            standard = dict(base, accountStatus=[ids], accountCount=1, collectedAccounts=1,
                            topicStatus=[dict(ids, topic="MATERIAL_DATA"),
                                         dict(ids, topic="STD_MATERIAL_DATA", status="empty", rowCount=0)],
                            rawCount=1, paymentDimension="image_mode",
                            columns=[""] * 10 + ["付费次数（game_pay_count）", "素材类型", "标题归因付费次数", "未分类归因付费次数"],
                            rows=[[DAY, "123", ACCOUNT, ACCOUNT, PRIVATE, 1, 2, 3, 4, "MATERIAL_DATA", 0, "竖版视频", None, None]])
            detail = dict(base, columns=[""] * 14, rows=[["12月15日", PRIVATE] + ["0"] * 12])
            item = dict(detail, provisional=False, note=PRIVATE)
            fields = [item["columns"], item["rows"]]
            clocks = dict(updatedAt=SAVED)
            if business == "orgalpha":
                editions = {name: dict(dataTopic=topic, errors={}, accounts={ACCOUNT: [0, 0, 0, 0]},
                                       totals=dict(spendFen=0, impressions=0, clicks=0, conversions=0))
                            for name, topic in (("marketing", "BASIC_DATA"), ("standard", "STD_BASIC_DATA"))}
                report = dict(base, columns=[""]*7, rows=[[PRIVATE, ACCOUNT, 0, 0, 0, 0, "已取得"]],
                              summary=dict(spend=0, impressions=0, clicks=0, conversions=0),
                              editionReports=editions, materialDetail=detail, standardMaterialDetail=standard)
                clocks["sourceUpdatedAt"] = SAVED
                fields.extend(["ready", PRIVATE, False])
            else:
                self.standard = standard
                report = dict(detail, accountCount=1, collectedAccounts=1, _missingMaterialAccounts=[])
                clocks["ordersAsOf"] = SAVED
                fields.append(PRIVATE)
            self.reports[business] = report
            item.update(clocks, contentHash=sha(fields, separators=(",", ":")))
            self.batch["reports"].append(item)
            self.receipts[business + ":" + DAY] = dict(
                sourceWatermarks=clocks, status="ready", rows=1, verifiedAt=SAVED, book=ACCOUNT, sheet=ACCOUNT,
                digest=sha([item["contentHash"], "ready", PRIVATE]))
        ms = int(NOW.timestamp() * 1000)
        self.ai = dict(at=ms, directoryAt=ms, ready=True, accounts=2, configured=2, selected=2, scopeErrors=0,
                       orders=True, alerts=[], oceanExpiresAt=ms+7200000, backupAt=ms, backupFailed=False,
                       diskFreeBytes=1024**3, devices=1, administrators=1, adminRequired=True)

    def inspect(self):
        with self.conn:
            self.conn.execute("DELETE FROM days")
            self.conn.execute("DELETE FROM orgbravo_standard_days")
            self.conn.execute("INSERT INTO orgbravo_standard_days VALUES (?,?)", (DAY, json.dumps(self.standard)))
            for business, report in self.reports.items():
                self.conn.execute("INSERT INTO days VALUES (?,?,?)", (business, DAY, json.dumps(report)))
        write(self.root / "run/ads-daily-feishu/batch.json", self.batch)
        write(self.root / "var/lib/ads-daily-feishu/receipts.json", self.receipts)
        write(self.root / "run/ai-ocean-orgbravo-v2/health-123.json", self.ai)
        before = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        result = check.inspect(self.root, [check.date.fromisoformat(DAY)], NOW)
        self.assertEqual(before, {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()})
        self.assertNotIn(PRIVATE, json.dumps(result, ensure_ascii=False))
        self.assertNotIn(ACCOUNT, json.dumps(result))
        return result

    def test_signed_final_and_current_ai(self):
        result = self.inspect()
        self.assertTrue(result["ok"], result)
        self.assertEqual(set(result["reports"][DAY]), {"orgbravo", "orgalpha"})
        self.assertTrue(all(r["digest_matched"] for r in result["reports"][DAY].values()))

    def test_previous_success_does_not_hide_partial_and_stale(self):
        self.reports["orgbravo"].update(lastAttempt=SAVED, lastAttemptStatus="partial",
                                        _lastAttemptDetails=dict(collectedAccounts=0, _missingMaterialAccounts=[ACCOUNT]))
        self.batch["reports"].pop()
        self.batch["deferred"].append(dict(business="orgbravo", date=DAY, reason="stale"))
        result = self.inspect()["reports"][DAY]["orgbravo"]
        self.assertEqual((result["saved"], result["attempt_accounts"], result["status"]), ("ready", 0, "partial"))
        self.assertIn("batch_stale", result["issues"])

    def test_content_and_receipt_checked_separately(self):
        self.batch["reports"][0]["rows"] = [[PRIVATE] * 14]
        self.receipts["orgbravo:" + DAY]["digest"] = "0" * 64
        result = self.inspect()["reports"][DAY]
        self.assertIn("delivery_unverified", result["orgalpha"]["issues"])
        self.assertIn("receipt_mismatch", result["orgbravo"]["issues"])
        self.assertFalse(result["orgbravo"]["digest_matched"])

    def test_all_unknown_image_modes(self):
        self.standard["rows"][0][-4:] = [None, "未分类", None, 0]
        self.assertIn("image_mode_unclassified", self.inspect()["reports"][DAY]["orgbravo"]["issues"])

    def test_exclusions_apply_on_business_day(self):
        exclusions = self.root / "etc/ads-daily/orgalpha-accounts.exclusions.json"
        write(exclusions, [dict(id=ACCOUNT, effectiveFrom="2026-12-16")])
        self.assertTrue(self.inspect()["ok"])
        write(exclusions, [dict(id=ACCOUNT, effectiveFrom=DAY)])
        self.assertFalse(self.inspect()["ok"])

    def test_missing_topic_and_roster_change(self):
        self.reports["orgalpha"]["standardMaterialDetail"]["topicStatus"].pop()
        self.conn.execute("INSERT INTO orgbravo_roster_changes VALUES (1, '2', ?, ?)", (DAY, PRIVATE))
        result = self.inspect()["reports"][DAY]
        self.assertIn("coverage_incomplete", result["orgbravo"]["issues"])
        self.assertIn("source_unverified", result["orgalpha"]["issues"])

    def test_stale_heartbeat_and_stale_snapshot(self):
        self.ai["at"] -= 300000
        self.reports["orgbravo"]["_collectionStartedAt"] = DAY + "T23:59:59+08:00"
        result = self.inspect()
        self.assertEqual(result["orgbravo_ai"]["status"], "stale")
        self.assertEqual(result["reports"][DAY]["orgbravo"]["status"], "stale")

    def test_pending_and_unavailable_evidence(self):
        self.receipts["orgalpha:" + DAY]["pendingDelivery"] = True
        del self.ai["at"]
        result = self.inspect()
        self.assertEqual(result["reports"][DAY]["orgalpha"]["status"], "pending")
        self.assertEqual(result["orgbravo_ai"]["status"], "unknown")

    def test_intraday_batch_cannot_certify_final_and_pending_is_preserved(self):
        self.batch["reports"][0]["provisional"] = True
        self.conn.execute("INSERT INTO pending VALUES ('orgbravo', ?)", (DAY,))
        result = self.inspect()["reports"][DAY]
        self.assertEqual(result["orgalpha"]["status"], "stale")
        self.assertEqual(result["orgbravo"]["status"], "pending")

    def test_missing_batch_preserves_receipt_without_certifying_it(self):
        self.batch = None
        for result in self.inspect()["reports"][DAY].values():
            self.assertEqual(result["status"], "unknown")
            self.assertEqual(result["receipt_rows"], 1)
            self.assertNotIn("digest_matched", result)

    def test_uncheckpointed_database(self):
        self.assertEqual(self.conn.execute("PRAGMA journal_mode=WAL").fetchone(), ("wal",))
        self.conn.execute("PRAGMA wal_autocheckpoint=0")
        result = self.inspect()
        self.assertEqual(result["reports"][DAY]["orgbravo"]["status"], "unknown")
        self.assertEqual(result["orgbravo_ai"]["status"], "ok")


if __name__ == "__main__":
    unittest.main()
