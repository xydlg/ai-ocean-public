from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

from package_release import build


class ReleaseTest(unittest.TestCase):
    def test_original_service_paths_load_their_own_profile(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            artifact = root / "release.tar.gz"
            build(artifact)
            with self.assertRaises(FileExistsError):
                build(artifact)
            with tarfile.open(artifact) as archive:
                archive.extractall(root)  # Archive built above from the source allowlist.
            for tenant in ("orgalpha", "orgbravo"):
                app = root / ("oceanengine-" + tenant)
                node = shutil.which("node")
                entry = app / "callback.mjs"
                self.assertEqual(entry.resolve(), app / "lib" / (tenant + ".mjs"))
                # Missing configuration must reach the tenant's CLI before any listen or I/O.
                result = subprocess.run([node, str(entry)], env={}, capture_output=True, text=True, timeout=10)
                self.assertNotEqual(result.returncode, 0)
                expected = "Orgalpha service configuration is incomplete" if tenant == "orgalpha" else "STATE_DIRECTORY"
                self.assertIn(expected, result.stderr)
            entry = root / "oceanengine-orgalpha" / "refresh.py"
            result = subprocess.run([sys.executable, "-IB", str(entry)], env={},
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr.strip(), "orgalpha_refresh invalid_configuration")
