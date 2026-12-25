import json
import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier


SESSION = Path(__file__).resolve().parents[1] / "scripts" / "session.py"


class BudgetEnvelopeTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.env = dict(os.environ, CODEX_HOME=home.name, PYTHONDONTWRITEBYTECODE="1")
        self.env.pop("OCEANENGINE_PROJECT_DIR", None)
        self.env.pop("OCEANENGINE_KNOWLEDGE_DB", None)

    def command(self, *args, data=None, success=True, script=SESSION):
        process = subprocess.run([sys.executable, "-B", str(script), *args], env=self.env,
                                 input=json.dumps(data) if data is not None else None,
                                 capture_output=True, text=True, timeout=12)
        self.assertEqual(process.returncode, 0 if success else 1, process.stderr)
        return json.loads(process.stdout if success else process.stderr)

    def start(self, *extra):
        return self.command("start", "--session-id", "sample", "--anchor", "合成主播",
                            "--accounts", "11,22", "--autopilot", *extra)

    def inventory(self, aid, projects, revision=0, success=True):
        return self.command("inventory", "--session", "sample", "--account", aid, success=success,
                            data={"projects": projects, "evidence": "测试", "expectedRevision": revision})

    def write_cap(self, amount, success=True):
        return self.command("set-budget-envelope", "--session", "sample", "--budget-envelope-yuan", amount,
                            success=success)

    def racing_commands(self, requests):
        barrier = Barrier(len(requests))
        def execute(request):
            arguments, data = request
            barrier.wait(timeout=8)
            return subprocess.run([sys.executable, "-B", str(SESSION), *arguments], env=self.env,
                                  input=json.dumps(data) if data is not None else None,
                                  capture_output=True, text=True, timeout=12)
        with ThreadPoolExecutor(max_workers=len(requests)) as pool:
            return list(pool.map(execute, requests))

    def test_legacy_opt_in_and_start_retry_preserves_current_cap(self):
        self.assertIsNone(self.start()["budgetEnvelopeFen"])
        projects = [{"id": "123", "budget": {"min": "5", "max": "7.11"}},
                    {"id": "234", "bid": {"min": "100", "max": "1000"}}, {"id": "345"}]
        self.inventory("11", projects)
        self.inventory("22", [{"id": "123", "budget": {"min": "0", "max": "12.89"}}])
        self.assertIn("授权上限之和", self.write_cap("19.99", success=False)["error"])
        self.assertIsNone(self.command("get", "--session", "sample")["budgetEnvelopeFen"])
        self.assertEqual(self.write_cap("20.00")["allocatedBudgetMaxFen"], 2000)
        self.assertEqual(self.start("--budget-envelope-yuan", "99")["budgetEnvelopeFen"], 2000)
        self.assertIn("授权上限之和", self.write_cap("0", success=False)["error"])
        state = self.command("inventory", "--session", "sample", "--account", "22", "--show")
        self.assertEqual((state["budgetEnvelopeFen"], state["allocatedBudgetMaxFen"]), (2000, 2000))

    def test_rebalance_at_limit_and_rollback_on_failed_update(self):
        self.start("--budget-envelope-yuan", "12")
        self.write_cap("10")
        self.assertEqual(self.start("--budget-envelope-yuan", "12")["budgetEnvelopeFen"], 1000)
        full = [{"id": "1", "budget": {"min": "0", "max": "10"}}, {"id": "2"}]
        self.inventory("11", full)
        # A released limit may be reassigned within one account regardless of input ordering.
        moved = [{"id": "2", "budget": {"min": "0", "max": "10"}}, {"id": "1"}]
        self.inventory("11", moved, revision=1)
        self.inventory("11", moved, revision=1)
        self.assertIn("授权上限之和", self.inventory("22", full, success=False)["error"])
        self.assertEqual(self.command("inventory", "--session", "sample", "--account", "22", "--show")["revision"], 0)
        self.command("stop-delivery", "--session", "sample", script=SESSION.with_name("action_log.py"))
        self.assertIn("收场", self.write_cap("11", success=False)["error"])
        self.command("end", "--session", "sample", "--outcome", "handed_off", "--reason", "明确测试交接")
        self.assertIn("活跃", self.write_cap("10", success=False)["error"])

    def test_concurrent_cross_account_reservations_fit_only_one(self):
        self.start("--budget-envelope-yuan", "12.10")
        packet = {"projects": [{"id": "1", "budget": {"min": "0", "max": "6.06"}}], "evidence": "并发测试"}
        results = self.racing_commands([(["inventory", "--session", "sample", "--account", aid], packet)
                                        for aid in ("11", "22")])
        self.assertEqual(sorted(result.returncode for result in results), [0, 1])
        self.assertIn("授权上限之和", next(r for r in results if r.returncode == 1).stderr)
        self.assertEqual(self.command("get", "--session", "sample")["allocatedBudgetMaxFen"], 606)

    def test_first_envelope_and_inventory_update_cannot_race_past_each_other(self):
        self.start()
        self.inventory("11", [{"id": "1", "budget": {"min": "0", "max": "8"}}])
        requests = [
            (["set-budget-envelope", "--session", "sample", "--budget-envelope-yuan", "12"], None),
            (["inventory", "--session", "sample", "--account", "22"],
             {"projects": [{"id": "2", "budget": {"min": "0", "max": "8"}}], "evidence": "并发测试"}),
        ]
        cap, inventory = self.racing_commands(requests)
        self.assertEqual(sorted((cap.returncode, inventory.returncode)), [0, 1])
        state = self.command("get", "--session", "sample")
        second = self.command("inventory", "--session", "sample", "--account", "22", "--show")
        if cap.returncode == 0:
            self.assertEqual((state["budgetEnvelopeFen"], state["allocatedBudgetMaxFen"], second["revision"]), (1200, 800, 0))
        else:
            self.assertEqual((state["budgetEnvelopeFen"], second["revision"]), (None, 1))
            self.assertEqual(self.write_cap("16")["allocatedBudgetMaxFen"], 1600)


if __name__ == "__main__":
    unittest.main()
