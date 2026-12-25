"""签发管理员工具的离线 SSH 与打包夹具。"""

from argparse import Namespace
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import shlex
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/issue-personal.py"
ISSUER = runpy.run_path(str(SCRIPT))
ID = "aaaaaaaa-0000-4000-8000-000000000803"
TOKEN = "f" * 42 + "A"


class OfflineSSH:
    def __init__(self):
        self.calls = []
        self.label = None
        self.disconnect = False
        self.revoke_failed = False
        self.revoke_after_write = False
        self.revoked = False
        self.invitation = {"id": ID, "token": TOKEN, "expiresAt": time.time_ns() // 1_000_000 + 60_000}

    def run(self, argv, **kwargs):
        remote = shlex.split(argv[-1])
        if remote[0] == "/bin/bash":
            assert remote[:4] == ["/bin/bash", "-o", "pipefail", "-c"]
            remote = shlex.split(remote[-1])
            assert remote[-2:] == ["|", "/usr/bin/cat"]
            remote = remote[:-2]
        assert remote[:len(ISSUER["ACCESS"])] == list(ISSUER["ACCESS"])
        operation, *arguments = remote[len(ISSUER["ACCESS"]):]
        self.calls.append((operation, argv, kwargs))
        if operation == "issue":
            self.label = arguments[0].removeprefix("--label=")
            if self.disconnect:
                raise subprocess.TimeoutExpired(argv, 1, output=TOKEN.encode(), stderr=TOKEN.encode())
            return self.result(argv, json.dumps(self.invitation))
        if operation == "list":
            row = {key: None for key in ISSUER["LIST_TIMES"]}
            row.update(id=ID, label=self.label or "离线收件人", issuedAt=1, expiresAt=self.invitation["expiresAt"],
                       revokedAt=2 if self.revoked else None, token=TOKEN, digest=TOKEN)
            return self.result(argv, json.dumps([row]))
        assert operation == "revoke" and arguments == ["--id=" + ID]
        self.revoked = self.revoke_after_write or not self.revoke_failed
        return self.result(argv, "已撤销 " + ID, 1 if self.revoke_failed else 0)

    @staticmethod
    def result(argv, output, code=0):
        return subprocess.CompletedProcess(argv, code, output.encode(), TOKEN.encode())


class IssuePersonalTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="issue-personal-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        known = self.root / '已核验 known_hosts'
        key = self.root / 'synthetic identity'
        for file in (known, key):
            file.touch(mode=0o600)
        self.options = Namespace(host="ubuntu@192.0.2.10", port=2201, known_hosts=known, key=key,
                                 out_dir=self.root, mac_out="个人-Mac.zip", windows_out="个人-Windows.zip",
                                 label="-张 三 '$(offline)'", runtime_dir=self.root, playwright_core=self.root, go=None)
        self.ssh = OfflineSSH()
        self.access = ISSUER["Access"](self.options, run=self.ssh.run)
        self.built = []

    def build(self, platform, output, options, invite):
        self.built.append((platform, invite))
        with output.open("xb") as archive:
            os.fchmod(archive.fileno(), 0o600)
            archive.write(platform.encode())

    def issue(self, build=None):
        with patch.object(sys, "platform", "darwin"):
            return ISSUER["issue_pair"](self.options, self.access, build or self.build)

    def operations(self):
        return [operation for operation, *_ in self.ssh.calls]

    def assert_clean(self):
        self.assertEqual(list(self.root.glob(".ai-ocean-issue-*")), [])

    def test_pair_shares_one_invite_and_ssh_uses_only_pinned_host(self):
        result = self.issue()
        self.assertEqual(result, {"id": ID, "label": self.ssh.label,
                                 "files": {"mac": str(self.root / self.options.mac_out),
                                           "windows": str(self.root / self.options.windows_out)}})
        self.assertNotIn(TOKEN, str(result))
        self.assertEqual(self.operations(), ["issue"])
        self.assertEqual(self.built, [("mac", self.ssh.invitation), ("windows", self.ssh.invitation)])
        self.assertTrue(self.ssh.label.startswith(self.options.label + " ["))
        for name in result["files"].values():
            self.assertEqual(stat.S_IMODE(Path(name).stat().st_mode), 0o600)
        _, argv, kwargs = self.ssh.calls[0]
        for flag in ("-T", "-a", "-x", "/dev/null", "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=/dev/null",
                     f'UserKnownHostsFile="{self.options.known_hosts}"', "ClearAllForwardings=yes", "BatchMode=yes",
                     "IdentityAgent=none", str(self.options.key), "2201"):
            self.assertIn(flag, argv)
        self.assertEqual(argv[-2], self.options.host)
        self.assertNotIn(TOKEN, str(argv))
        self.assertEqual(kwargs["stdout"], subprocess.PIPE)
        self.assertEqual(kwargs["stderr"], subprocess.PIPE)
        self.assert_clean()

    def test_refuses_existing_or_duplicate_output_before_issuing(self):
        occupied = self.root / self.options.windows_out
        occupied.symlink_to(self.root / "missing")
        with self.assertRaisesRegex(ISSUER["IssueError"], "输出路径已存在"):
            self.issue()
        self.assertTrue(occupied.is_symlink())
        self.options.mac_out = self.options.windows_out.upper()
        with self.assertRaisesRegex(ISSUER["IssueError"], "不同的 ZIP"):
            self.issue()
        self.assertEqual(self.operations(), [])

    def test_repeat_uses_new_label_with_new_output_names(self):
        first = self.issue()
        self.options.mac_out = "再次-Mac.zip"
        self.options.windows_out = "再次-Windows.zip"
        second = self.issue()
        self.assertNotEqual(first["label"], second["label"])
        self.assertEqual(self.operations(), ["issue", "issue"])
        self.assert_clean()

    def test_build_failure_revokes_and_never_shows_raw_diagnostics(self):
        def packager(argv, **kwargs):
            self.assertEqual(json.loads(kwargs["input"]), self.ssh.invitation)
            self.assertNotIn(TOKEN, str(argv))
            if argv[argv.index("--platform") + 1] == "mac":
                self.build("mac", Path(argv[argv.index("--out") + 1]), self.options, self.ssh.invitation)
                return self.ssh.result(argv, TOKEN)
            return self.ssh.result(argv, TOKEN, 1)

        def build(*args):
            ISSUER["build_package"](*args, run=packager)

        with self.assertRaisesRegex(ISSUER["IssueError"], "windows 包构建失败") as raised:
            self.issue(build)
        self.assertIn("已核实撤销 " + ID, str(raised.exception))
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.operations(), ["issue", "revoke"])
        self.assertFalse(list(self.root.glob("*.zip")))
        self.assert_clean()

    def test_second_publish_collision_recovers_only_own_output(self):
        other = self.root / self.options.windows_out

        def build(platform, output, *args):
            self.build(platform, output, *args)
            if platform == "windows":
                other.write_text("competing file")

        with self.assertRaisesRegex(ISSUER["IssueError"], "输出路径被占用"):
            self.issue(build)
        self.assertEqual(self.operations(), ["issue", "revoke"])
        self.assertFalse((self.root / self.options.mac_out).exists())
        self.assertEqual(other.read_text(), "competing file")
        self.assert_clean()

    def test_missing_issue_receipt_recovers_by_exact_label_and_revokes(self):
        self.ssh.disconnect = True
        with self.assertRaisesRegex(ISSUER["IssueError"], "未取得回执") as raised:
            self.issue()
        self.assertIn("已核实撤销 " + ID, str(raised.exception))
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.operations(), ["issue", "list", "revoke"])
        self.assertEqual(self.built, [])
        self.assert_clean()

    def test_controlled_interrupt_cleans_and_reports_unconfirmed_revoke(self):
        self.ssh.revoke_failed = True

        def interrupt(*_args):
            raise KeyboardInterrupt()

        with self.assertRaisesRegex(ISSUER["IssueError"], "撤销未确认.*" + ID) as raised:
            self.issue(interrupt)
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.operations(), ["issue", "revoke", "list"])
        self.assert_clean()

    def test_missing_revoke_receipt_accepts_revoked_record_from_list(self):
        self.ssh.revoke_failed = True
        self.ssh.revoke_after_write = True

        def fail(*_args):
            raise ISSUER["IssueError"]("合成打包失败")

        with self.assertRaisesRegex(ISSUER["IssueError"], "已核实撤销 " + ID):
            self.issue(fail)
        self.assertEqual(self.operations(), ["issue", "revoke", "list"])
        self.assert_clean()

    def test_list_and_revoke_command_output_only_contains_metadata(self):
        main = ISSUER["main"]
        command = ["--host", self.options.host, "--known-hosts", str(self.options.known_hosts), "--key", str(self.options.key)]
        for operation, arguments in (("list", []), ("revoke", ["--id", ID])):
            stdout = io.StringIO()
            argv = [str(SCRIPT), operation, *command, *arguments]
            with patch.dict(main.__globals__, {"Access": lambda _: self.access}), patch.object(sys, "argv", argv), \
                    contextlib.redirect_stdout(stdout), patch.object(ISSUER["signal"], "signal"):
                main()
            self.assertIn(ID, stdout.getvalue())
            self.assertNotIn(TOKEN, stdout.getvalue())
        self.assertEqual(self.operations(), ["list", "revoke"])


if __name__ == "__main__":
    unittest.main()
