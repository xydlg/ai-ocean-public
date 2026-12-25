"""Exercise the deployed CLI with a temporary access database and real pipes."""

import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from urllib.parse import quote


CLI = Path(__file__).with_name("operator-access.mjs").resolve()
ROOT = CLI.parents[2]
ACCESS = (ROOT / "src/simple/shared-center-access.mjs").as_uri()
PERMANENT = (1 << 53) - 1
DAY = 86_400_000


def module_url(source):
    return "data:text/javascript," + quote(source, safe="")


class OperatorAccessTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="ocean-operator-access-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.directory = root / "access"
        fixture = module_url(f"""
            import {{openSharedAccess as open}} from {json.dumps(ACCESS)};
            export const openSharedAccess = () => open({json.dumps(str(self.directory))});
        """)
        preload = module_url(f"""
            import {{registerHooks}} from 'node:module';
            registerHooks({{resolve(specifier, context, next) {{
                const resolved = next(specifier, context);
                if (context.parentURL === {json.dumps(CLI.as_uri())} && resolved.url === {json.dumps(ACCESS)}) {{
                    return {{url: {json.dumps(fixture)}, shortCircuit: true}};
                }}
                return resolved;
            }}}});
        """)
        self.command = ["node", "--permission", f"--allow-fs-read={ROOT}", f"--allow-fs-read={root}",
                        f"--allow-fs-write={root}", "--import", preload, CLI]

    def cli(self, *args):
        return subprocess.run([*self.command, *args], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, encoding="utf-8", timeout=8)

    def test_permanent_opt_in_keeps_regular_issue_list_and_revoke_working(self):
        result = self.cli("issue", "--label", "长期使用", "--permanent")
        self.assertEqual(result.returncode, 0, result.stderr)
        permanent = json.loads(result.stdout)
        self.assertEqual(set(permanent), {"id", "token", "expiresAt"})
        self.assertEqual(permanent["expiresAt"], PERMANENT)
        self.assertIn(permanent["id"], result.stderr)
        self.assertNotIn(permanent["token"], result.stderr)

        result = self.cli("issue", "--label=普通邀请")
        self.assertEqual(result.returncode, 0, result.stderr)
        ordinary = json.loads(result.stdout)
        result = self.cli("list")
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {row["id"]: row for row in json.loads(result.stdout)}
        self.assertEqual(rows[permanent["id"]]["expiresAt"], PERMANENT)
        self.assertEqual(ordinary["expiresAt"], rows[ordinary["id"]]["issuedAt"] + DAY)
        self.assertNotIn(permanent["token"], result.stdout)
        self.assertNotIn(ordinary["token"], result.stdout)

        result = self.cli("revoke", "--id", permanent["id"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), f"已撤销 {permanent['id']}")
        result = self.cli("list")
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {row["id"]: row for row in json.loads(result.stdout)}
        self.assertIsNotNone(rows[permanent["id"]]["revokedAt"])
        self.assertIsNone(rows[ordinary["id"]]["revokedAt"])

    def test_rejects_invalid_permanent_arguments_before_opening_database(self):
        issue = ("issue", "--label", "合成标签")
        for args in (("issue", "--permanent"), ("list", "--permanent"),
                     ("revoke", "--id", "invalid", "--permanent"), (*issue, "--permanent=false"),
                     (*issue, "--permanent", "false"), (*issue, "--permanent", "--permanent"),
                     (*issue, "--permanent", "--label", "重复"), (*issue, "--permanent", "--")):
            with self.subTest(args=args):
                result = self.cli(*args)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertIn("用法", result.stderr)
        self.assertFalse(self.directory.exists())


if __name__ == "__main__":
    unittest.main()
