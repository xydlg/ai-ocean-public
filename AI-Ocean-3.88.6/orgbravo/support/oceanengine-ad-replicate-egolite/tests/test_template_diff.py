"""Run locally with python3 -B -m unittest discover -s tests. No browser or network."""
import base64
import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "template.py"
ACCOUNT = "9000000000000010"
SOURCE_PROJECT = "9900000000000001001"
TARGET_PROJECT = "9900000000000001002"
OTHER_PROJECT = "9900000000000001003"


def field(key, value):
    return {"key": key, "field": key, "value": value, "state": "known", "role": "config"}


def page(level, mode, project_id):
    source = {"version": "legacy", "level": level, "formMode": mode, "accountId": ACCOUNT,
              "visibleAccountId": ACCOUNT, "accountIdVerified": True, "projectId": project_id}
    if level == "project":
        return {"key": level, "source": source, "fields": [field("budget", 50000)],
                "coverage": {"fields": "complete", "titles": "not_applicable", "videos": "not_applicable"}}
    source.update(parentProjectIdVerified=True, visibleParentProjectId=project_id,
                  promotionId="9900000000000001004" if mode == "edit" else None)
    return {"key": level, "source": source, "fields": [field("adName", "测试单元")], "titles": ["标题"],
            "videos": [{"id": "9900000000000001005"}],
            "coverage": {"fields": "complete", "titles": "complete", "videos": "complete"}}


class ReplicationEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.dir = Path(self.scratch.name)
        self.source = [page("project", "edit", SOURCE_PROJECT), page("ad", "edit", SOURCE_PROJECT)]
        self.actual = [page("project", "create", TARGET_PROJECT), page("ad", "create", TARGET_PROJECT)]

    def save(self, name, obj):
        dest = self.dir / name
        dest.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
        return str(dest)

    def compare(self, expected, actual, *flags, code):
        template = {"name": "多层广告", "schema": "oceanengine-ad-template/v1", "layers": expected}
        command = [sys.executable, "-B", str(SCRIPT), "diff", "--template", self.save("template.json", template)]
        for i, record in enumerate(actual):
            command.extend(["--actual", self.save(f"readback-{i}.json", record)])
        result = subprocess.run(command + list(flags), capture_output=True, text=True)
        self.assertEqual(result.returncode, code, result.stderr or result.stdout[:500])
        return json.loads(result.stdout)

    def test_dashboard_packet_compares_inline_records_without_files_or_release_claim(self):
        payload = {"operation": "learn", "name": "离线", "captures": self.source}
        def packet(data):
            return subprocess.run([sys.executable, "-B", str(SCRIPT), "packet"],
                                  input=json.dumps(data), capture_output=True, text=True)
        result = packet(payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        learned = json.loads(result.stdout)
        result = packet({"operation": "diff", "template": learned, "captures": self.actual[:1],
                         "overrides": {"project": {"budget": 60000}}})
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["status"], "differences")
        self.assertFalse(report["replicationVerified"])
        # Inline input can never choose a file to read, even a valid in-directory image.
        malicious = copy.deepcopy(self.source[:1])
        malicious[0]["cardImage"] = "/private/tmp/template.png"
        result = packet(dict(payload, captures=malicious))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("附件", result.stderr)

    def test_separately_verified_drafts_and_parent(self):
        r = self.compare(self.source, self.actual, code=0)
        self.assertTrue(r["replicationVerified"])
        self.assertEqual(r["parentLinks"][0]["status"], "matched")
        self.assertEqual(r["parentLinks"][0]["visibleParentId"], TARGET_PROJECT)

    def test_edit_cannot_impersonate_readback_but_content_can_be_compared(self):
        r = self.compare(self.source, self.source, code=2)
        self.assertFalse(r["replicationVerified"])
        self.assertTrue(all(l["targetForm"]["formModeStatus"] == "different" for l in r["layers"]))
        pure = self.compare(self.source, self.source, "--content-only", code=0)
        self.assertEqual(pure["mode"], "content_only")
        self.assertFalse(pure["replicationVerified"])

    def test_unknown_form_mode_is_not_promoted_by_create_url(self):
        source = self.actual[0]["source"]
        del source["formMode"]
        source["url"] = f"https://ad.oceanengine.com/superior/create-project?aadvid={ACCOUNT}&is_create=1"
        r = self.compare(self.source[:1], self.actual[:1], code=2)
        self.assertEqual(r["layers"][0]["targetForm"]["formModeStatus"], "unknown")

    def test_older_edit_url_survives_learning_as_explicit_edit(self):
        src = copy.deepcopy(self.source[0])
        del src["source"]["formMode"]
        src["source"]["url"] = f"https://ad.oceanengine.com/superior/create-project?aadvid={ACCOUNT}&project_id={SOURCE_PROJECT}&is_update=1"
        filename = self.save("old-edit.json", src)
        target = str(self.dir / "learned.json")
        result = subprocess.run([sys.executable, "-B", str(SCRIPT), "learn", "--input", filename, "--out", target],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(Path(target).read_text())["layers"][0]["source"]["formMode"], "edit")

    def test_unassigned_project_is_distinct_from_existing_parent_test(self):
        self.actual[0]["source"]["projectId"] = None
        self.actual[1]["source"].update(projectId=OTHER_PROJECT, visibleParentProjectId=OTHER_PROJECT)
        r = self.compare(self.source, self.actual, "--target-parent-id", OTHER_PROJECT, code=2)
        link = r["parentLinks"][0]
        self.assertEqual(link["existingParentStatus"], "matched")
        self.assertEqual(link["status"], "unknown")
        self.assertFalse(r["replicationVerified"])

    def test_different_and_invisible_parents(self):
        self.actual[1]["source"].update(projectId=OTHER_PROJECT, visibleParentProjectId=OTHER_PROJECT)
        r = self.compare(self.source, self.actual, code=2)
        self.assertEqual(r["parentLinks"][0]["status"], "different")
        self.actual[1]["source"].update(projectId=TARGET_PROJECT, visibleParentProjectId=None, parentProjectIdVerified=False)
        r = self.compare(self.source, self.actual, code=2)
        self.assertEqual(r["parentLinks"][0]["unitParentStatus"], "unknown")
        self.actual[1]["source"].update(visibleParentProjectId=OTHER_PROJECT)
        r = self.compare(self.source, self.actual, code=2)
        self.assertEqual(r["parentLinks"][0]["unitParentStatus"], "different")

    def test_full_parent_retains_project_budget_override_and_missing_unit(self):
        self.actual[0]["fields"][0]["value"] = 5432
        overrides = self.save("overrides.json", {"project": {"budget": 5432}})
        r = self.compare(self.source, self.actual[:1], "--overrides", overrides, code=2)
        self.assertEqual(r["layers"][0]["fields"][0]["status"], "matched")
        self.assertEqual(r["layers"][1]["status"], "missing")
        self.assertFalse(r["replicationVerified"])

    def test_independent_unit_requires_specific_existing_parent(self):
        r = self.compare(self.source[1:], self.actual[1:], code=2)
        self.assertEqual(r["parentLinks"][0]["scope"], "unit_under_existing_project")
        self.compare(self.source[1:], self.actual[1:], "--target-parent-id", OTHER_PROJECT, code=2)
        r = self.compare(self.source[1:], self.actual[1:], "--target-parent-id", TARGET_PROJECT, code=0)
        self.assertTrue(r["replicationVerified"])

    def test_account_verification_is_part_of_target_evidence(self):
        self.actual[0]["source"].update(accountIdVerified=False, visibleAccountId=None)
        r = self.compare(self.source[:1], self.actual[:1], code=2)
        self.assertEqual(r["layers"][0]["targetForm"]["accountStatus"], "unknown")
        self.actual[0]["source"]["visibleAccountId"] = "1234"
        r = self.compare(self.source[:1], self.actual[:1], code=2)
        self.assertEqual(r["layers"][0]["targetForm"]["accountStatus"], "different")

    def test_legacy_wecom_goal_alias_preserves_both_labels_and_requires_same_event(self):
        expected, actual = self.source[:1], self.actual[:1]
        old, new = "微信-添加企业微信", "微信_添加企业微信"
        expected[0]["fields"] += [field("optimizationGoal", old), field("eventAssetName", "测试事件资产甲")]
        actual[0]["fields"] += [field("optimizationGoal", new), field("eventAssetName", "另一事件资产")]
        report = self.compare(expected, actual, code=2)
        rows = {r["key"]: r for r in report["layers"][0]["fields"]}
        self.assertEqual(rows["optimizationGoal"]["status"], "matched")
        self.assertEqual((rows["optimizationGoal"]["expected"][0]["value"],
                          rows["optimizationGoal"]["actual"][0]["value"]), (old, new))
        self.assertEqual(rows["eventAssetName"]["status"], "different")
        actual[0]["fields"][-1]["value"] = "测试事件资产甲"
        self.compare(expected, actual, code=0)
        actual[0]["fields"][-2]["value"] = "微信_其他目标"
        self.compare(expected, actual, code=2)
        actual[0]["fields"][-2]["value"] = new
        for layer in (expected[0], actual[0]):
            layer["source"]["version"] = "zhiqing"
        self.compare(expected, actual, code=2)
        for layer in (expected[0], actual[0]):
            layer["source"]["version"] = "legacy"
            layer["fields"].pop()
        report = self.compare(expected, actual, code=2)
        self.assertEqual(report["status"], "unverified")

    def test_main_image_identity_uses_platform_keys_when_preview_is_absent(self):
        (self.dir / "preview.png").write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWo8AAAAASUVORK5CYII="))
        expected, actual = self.source[:1], self.actual[:1]
        product = "tos-cn-i-example00/00000000000000000000000000000001"
        expected[0]["cardImage"] = "preview.png"
        for layer in (expected[0], actual[0]):
            layer.update(key="combined")
            layer["source"].update(level="combined", version="zhiqing")
            layer["fields"].append(field("productImage", product))
        report = self.compare(expected, actual, code=0)
        proof = report["layers"][0]["productImagePreview"]
        self.assertEqual((proof["role"], proof["assetStatus"]), ("reference", "matched"))
        actual[0]["fields"][-1]["value"] = "tos-cn-i-example00/elsewhere000000001"
        report = self.compare(expected, actual, code=2)
        self.assertEqual(report["layers"][0]["productImagePreview"]["assetStatus"], "different")
        for layer in (expected[0], actual[0]):
            layer["fields"][-1]["value"] = "红底「测试示例」"
        report = self.compare(expected, actual, code=2)
        self.assertEqual(report["status"], "unverified")


if __name__ == "__main__":
    unittest.main()
