"""比较合成素材授权的证据校验和 SQLite 记账命令。传入优化前的完整源码目录。"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns
from zoneinfo import ZoneInfo


SCRIPT = Path(__file__).resolve()
ROOT = SCRIPT.parents[3]
# 看板每场最多 min(2000, 100 * 绑定户数) 条授权。每户单轮最多读取 4 条素材补证。
# 5000 条是 Python 账本的授权上限，仅用于账本压力测试。
CASES = (
    ("单笔授权", 40, 1, 1),
    ("单户场次上限", 1000, 100, 4),
    ("多户场次授权集中于一户", 5000, 2000, 4),
    ("账本授权上限", 5000, 5000, 4),
)


def signature(result):
    return hashlib.sha256(json.dumps(result, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def fixture(case_number, rows, count, supplement_count, instant):
    zone = "Asia/Shanghai" if instant.hour == 23 else "UTC"
    local = instant.astimezone(ZoneInfo(zone))
    day, updated = local.date().isoformat(), local.strftime("%m-%d %H:%M更新")
    account, project = f"{case_number + 1:03}", "002"
    grants = [
        dict(accountId=account, projectId=project, materialId=f"{i:06}", edition="standard", kind="materialSwitch",
             direction="pause" if i % 2 else "enable", expiresAt=int(instant.timestamp() * 1000) + 600000,
             maxCount=1, cooldownSec=0, automatic=False)
        for i in range(count)
    ]
    raw = dict(accountId=account, day=day, updated=updated, capturedAt=local.isoformat(),
               pageUpdates=[{"page": 1, "updated": updated}], projects=[{
                   "id": project, "spend": 20, "impr": 25, "clicks": 1, "pay": 1, "switchOn": True,
                   "materials": [dict(id=f"{i:06}", switchOn=bool(i % 2)) for i in range(rows)],
                   "controlMaterials": [dict(accountId=account, projectId=project, materialId=f"{i:06}",
                                             day=day, platformTime=updated, enabled=bool(i % 2), enabledCount=i)
                                        for i in range(supplement_count)],
               }])
    scope = dict(id=f"fixture-{case_number}", accountId=account, observedProjectIds=[project], projectIds=[], mode="auto", timeZone=zone,
                 revision=1, planId="fixture", planAiMember=True, anchor="合成", goal="回归", allowEnable=False,
                 allowPause=False, policyV1={"extraGrants": grants})
    return scope, raw, grants


def time_calls(call, repetitions, expected):
    samples = []
    for _ in range(7):
        start = perf_counter_ns()
        for _ in range(repetitions):
            result = call()
        samples.append((perf_counter_ns() - start) / (1_000_000 * repetitions))
        assert result == expected
    return median(samples)


def measure(ledger, worker, instant):
    result = {}
    for index, (name, rows, count, supplements) in enumerate(CASES):
        scope, raw, grants = fixture(index, rows, count, supplements, instant)
        sid = scope["id"]
        with closing(ledger.action_log.connect()) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS dashboard_automatic_scopes(session_id TEXT PRIMARY KEY, project_ids TEXT NOT NULL)")
            ledger.configure(db, scope)
        points = ledger.grants.raw_points(raw, grants)
        assert len(points) == count + supplements
        raw_ms = time_calls(lambda: ledger.grants.raw_points(raw, grants), 2000 if count == 1 else 1, points)

        timings, expected = [], None
        for round_number in range(5):
            packet = dict(roundId=f"fixture-{round_number}", dashboardRevision=1, browserEvidenceDigest="b"*64,
                          reports=[raw], errors=[])
            payload = json.dumps(packet, ensure_ascii=False).encode()
            with closing(ledger.ledger.open_db()) as db, db:
                for table in ("knowledge_packets", "rounds", "account_state"):
                    db.execute(f"DELETE FROM {table} WHERE session_id=?", (sid,))
            start = perf_counter_ns()
            command = subprocess.run([sys.executable, "-B", str(worker), "record", "--session", sid],
                                     input=payload, capture_output=True, timeout=30, check=True)
            timings.append((perf_counter_ns() - start) / 1_000_000)
            receipt = json.loads(command.stdout)
            assert receipt.pop("roundId") == packet["roundId"]
            assert receipt["dashboardActionPoint"] == points
            if expected is not None:
                assert receipt == expected
            expected = receipt
        result[name] = dict(rows=rows, grants=count, supplements=supplements, resultSha256=signature(expected),
                            evidenceP50Ms=raw_ms, commandP50Ms=median(timings))
    return result


def run_checkout(checkout, instant):
    sys.path.insert(0, str(checkout / "src/dashboard"))
    import ledger

    with TemporaryDirectory(prefix="oe-material-bench-") as directory:
        os.environ["CODEX_HOME"] = directory
        os.environ["AI_OCEAN_DASHBOARD_DIR"] = directory
        os.environ["OCEANENGINE_KNOWLEDGE_DB"] = str(Path(directory) / "knowledge.sqlite3")
        worker = checkout / "support/oceanengine-ad-monitor-egolite-02e/scripts/session.py"
        return measure(ledger, worker, instant)


def compare(baseline):
    instant = datetime.now(timezone.utc).isoformat()
    results = []
    for checkout in (baseline, ROOT):
        sample = subprocess.run([sys.executable, "-IB", str(SCRIPT), str(checkout), "--sample-at", instant],
                                check=True, stdout=subprocess.PIPE, text=True, env={}, timeout=120)
        results.append(json.loads(sample.stdout))
    before, after = results
    for name, current in after.items():
        original = before[name]
        assert original["resultSha256"] == current["resultSha256"], name
        print(json.dumps({"case": name, **current, "baselineEvidenceP50Ms": original["evidenceP50Ms"],
                          "baselineCommandP50Ms": original["commandP50Ms"],
                          "evidenceSpeedup": original["evidenceP50Ms"] / current["evidenceP50Ms"],
                          "commandSpeedup": original["commandP50Ms"] / current["commandP50Ms"]}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="优化前的源码目录")
    parser.add_argument("--sample-at", type=datetime.fromisoformat, help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.sample_at is None:
        compare(options.checkout.resolve())
    else:
        print(json.dumps(run_checkout(options.checkout.resolve(), options.sample_at), ensure_ascii=False))
