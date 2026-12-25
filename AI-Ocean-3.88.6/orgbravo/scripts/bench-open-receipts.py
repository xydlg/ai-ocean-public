"""Time recovery of outstanding actions using a disposable ledger and the actual list command."""
import hashlib
import json
import os
from contextlib import closing
from pathlib import Path
from statistics import median
import sys
from tempfile import TemporaryDirectory
from time import perf_counter_ns

project = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project / "support/oceanengine-ad-monitor-egolite-02e/scripts"))
import action_log


def measure(call, expected):
    samples = []
    for index in range(46):
        start = perf_counter_ns()
        result = call()
        elapsed = (perf_counter_ns() - start) / 1_000_000
        assert result == expected
        if index >= 5:
            samples.append(elapsed)
    return {"p50Ms": median(samples), "p95Ms": sorted(samples)[38]}


def benchmark(closed):
    args = action_log.parser().parse_args(["list", "--session", "show", "--open"])
    with TemporaryDirectory() as home:
        os.environ["CODEX_HOME"] = home
        with closing(action_log.connect()) as db, db:
            db.execute("INSERT INTO sessions(id,anchor,accounts,zone) VALUES('show','fixture','[\"1\"]','UTC')")
            db.executemany("""INSERT INTO actions(sessionId,actionKey,accountId,projectId,materialId,field,
                fieldLabel,oldValue,newValue,reason,status,createdAt,updatedAt)
                VALUES('show',?,'1',?,'','project-switch','','off','on','fixture',?,'2026-01-01','2026-01-01')""",
                ((str(i), str(i % 100), "uncertain" if i == 0 else "verified") for i in range(closed+1)))
        with closing(action_log.connect()) as db:
            expected = action_log.list_receipts(db, args)
            assert [r["actionKey"] for r in expected["receipts"]] == ["0"] and expected["nextBefore"] is None
            digest = hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest()
            return {"closed": closed, "uncertain": 1, "resultSha256": digest,
                    "openConnection": measure(lambda: action_log.list_receipts(db, args), expected),
                    "commandIncludingReconnect": measure(lambda: action_log.run(args), expected)}


if __name__ == "__main__":
    print(json.dumps([benchmark(size) for size in (120, 7200)], indent=2))
