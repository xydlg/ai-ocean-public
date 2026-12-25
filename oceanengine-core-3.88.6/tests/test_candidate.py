from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy/candidate"))
import install_candidate as installer

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(os.environ.get("OE_AI_SOURCE", ROOT / "orgbravo-runtime")).resolve()
SCRIPT = ROOT / "deploy/company/release.py"


class Candidate(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)

    def build(self, target, source=SOURCE, code=0):
        proc = subprocess.run([sys.executable, "-ISB", SCRIPT, "--ai-source", source, "--out", target],
                              text=True, capture_output=True, timeout=10)
        self.assertEqual(proc.returncode, code, proc.stderr)
        if not code:
            summary = json.loads(proc.stdout)
            self.assertFalse(summary["controlEnabled"])
            self.assertEqual(summary["sha256"], sha256(target.read_bytes()).hexdigest())
            return summary

    def test_reproducible_executable_and_isolated(self):
        target = self.folder / "release.tar"
        result = self.build(target)
        self.assertEqual(self.build(self.folder / "another.tar"), result)
        self.build(target, code=1)
        self.assertEqual(result["sha256"], sha256(target.read_bytes()).hexdigest())
        with tarfile.open(target) as archive:
            names = archive.getnames()
            self.assertEqual(len(names), result["files"] + 1)
            self.assertFalse(any(name.endswith((".token", ".sqlite3", ".env", ".pem", ".key", ".log"))
                                 or "oe-delivery-" in name or "nginx" in name or "callback" in name for name in names))
            for member in archive:
                self.assertTrue(member.isfile())
                file = (self.folder / member.name).resolve()
                self.assertIn(self.folder.resolve(), file.parents)
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(archive.extractfile(member).read())
        for row in (self.folder / "SHA256SUMS").read_text().splitlines():
            digest, path = row.split("  ", 1)
            self.assertEqual(sha256((self.folder / path).read_bytes()).hexdigest(), digest)
        check = """import {loadRuntime} from './api/orgbravo-runtime.mjs';
import {createControlService} from './api/control.mjs';
import {createRouter} from './api/router.mjs';
const runtime = await loadRuntime(new URL('./orgbravo-runtime/', import.meta.url), {deployed: true});
const policy = {collectionAccountIds:['123'],controlAccountIds:[],actions:[],maxBudgetFen:0,maxBidFen:0};
const service = createControlService({runtime, appId:runtime.orgbravoAppId,policy});
if (typeof createRouter !== 'function' || service.listening) process.exit(1);
service.close();"""
        subprocess.run(["node", "--input-type=module", "-e", check], cwd=self.folder, check=True, timeout=10)
        control = (self.folder / "deploy/company/oe-control-orgbravo.service").read_text()
        self.assertIn("Environment=OE_CONTROL_ENABLE=0", control)
        for unit in (self.folder / "deploy").glob("**/*.service"):
            self.assertNotIn("owns-renewal", unit.read_text())
            self.assertNotIn("gateway-enabled", unit.read_text())

    def test_render(self):
        target = self.folder / "shadow.tar"
        digest = self.build(target)["sha256"]
        with self.assertRaises(SystemExit):
            installer.read_package(target, '0' * 64)
        files = installer.read_package(target, digest)
        units = installer.render(files)
        self.assertEqual(set(units), installer.UNITS | {installer.SLICE})
        self.assertNotIn(b'oe-query-scope.timer', units['oe-company@.service'])
        for name in ('oe-company@.service', 'oe-company-router.service', 'oe-control-orgbravo.service'):
            self.assertIn(b'Environment=OE_CANDIDATE=1\n',units[name])
            self.assertIn(b'Slice=oecandidate.slice\n',units[name])
        self.assertIn(b'Environment=OE_QUERY_PORT=18775\n', units['oe-company-router.service'])
        self.assertIn(b':/run/oe-control-orgbravo/projection.sock\n',units['oe-control-orgbravo.service'])
        self.assertNotIn(b'oe-delivery-orgbravo',b''.join(units.values()))
        self.assertIn(b'ReadOnlyPaths=/var/lib/ads-daily\n',units['oe-query-scope.service'])
        for path, old, new in (
            ('deploy/company/oe-company-router.service', b'18775',b'8788'),
            ('deploy/company/oe-control-orgbravo.service', b'OE_CONTROL_ENABLE=0',b'OE_CONTROL_ENABLE=1'),
            ('deploy/query/oe-query-scope.service', b'ReadOnlyPaths=',b'ReadWritePaths='),
        ):
            with self.subTest(path=path), self.assertRaises(SystemExit):
                installer.render(files | {path:files[path].replace(old,new)})

    def test_rejects_source_drift(self):
        paths = json.loads((ROOT / "config/orgbravo-runtime.json").read_bytes())
        for name in paths:
            path = self.folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(SOURCE / name, path)
        target = self.folder / "release.tar"
        module = self.folder / "src/orgbravo/writer.mjs"
        module.write_bytes(module.read_bytes() + b"\n")
        self.build(target, self.folder, 1)
        self.assertFalse(target.exists())
        module.unlink()
        module.symlink_to(SOURCE / "src/orgbravo/writer.mjs")
        self.build(target, self.folder, 1)
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
