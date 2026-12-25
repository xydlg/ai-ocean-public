"""用合成 SSH 回执和临时文件测试激活码签发。"""

from argparse import Namespace
from contextlib import redirect_stdout
import errno
import io
import json
import os
from pathlib import Path
import pty
import runpy
import select
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/issue-activation.py"
LAUNCHER = SCRIPT.with_name("issue-device.command")
ACTIVATION = runpy.run_path(str(SCRIPT))
ID = "aaaaaaaa-0000-4000-8000-000000000803"
TOKEN = "f" * 42 + "A"


class OfflineServer:
    def __init__(self):
        self.calls = []
        self.after_issue = lambda: None
        self.allow_revoke = True
        self.lose_revoke_receipt = False
        self.lose_issue_receipt = False
        self.label = "合成收件人"
        self.revoked = None
        self.now = time.time_ns() // 1_000_000
        self.expires_at = self.now + 60_000

    def run(self, argv, **kwargs):
        remote = shlex.split(argv[-1])
        if remote[0] == "/bin/bash":
            remote = shlex.split(remote[-1])
            assert remote[-2:] == ["|", "/usr/bin/cat"]
            remote = remote[:-2]
        assert remote[:7] == list(ACTIVATION["personal"]["ACCESS"])
        operation, *arguments = remote[7:]
        self.calls.append((operation, arguments, argv, kwargs))
        if operation == "issue":
            self.label = arguments[0].removeprefix("--label=")
            self.after_issue()
            if self.lose_issue_receipt:
                raise subprocess.TimeoutExpired(argv, 30, output=TOKEN.encode(), stderr=TOKEN.encode())
            value = {"id": ID, "token": TOKEN, "expiresAt": self.expires_at}
            return self.result(argv, json.dumps(value))
        if operation == "list":
            return self.result(argv, json.dumps([{"id": ID, "label": self.label, "issuedAt": self.now,
                                                  "expiresAt": self.expires_at, "redeemedAt": None,
                                                  "sessionExpiresAt": None, "revokedAt": self.revoked, "token": TOKEN}]))
        if operation == "revoke":
            assert arguments == ["--id=" + ID]
            if not self.allow_revoke:
                return self.result(argv, TOKEN, 1)
            self.revoked = self.now
            return self.result(argv, f"已撤销 {ID}" if not self.lose_revoke_receipt else TOKEN)
        raise AssertionError(operation)

    @staticmethod
    def result(argv, value, status=0):
        return subprocess.CompletedProcess(argv, status, value.encode(), TOKEN.encode())


class IssueActivationTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory(prefix="issue-activation-")
        self.addCleanup(workspace.cleanup)
        self.directory = Path(workspace.name).resolve()
        self.options = Namespace(operation="issue", host="ubuntu@192.0.2.30", port=2201,
                                 key=self.directory / "synthetic key", known_hosts=self.directory / "known hosts",
                                 label="收件人 '$(offline)'", out=self.directory / "激活码.txt", permanent=False)
        self.options.key.touch(mode=0o600)
        self.options.known_hosts.touch(mode=0o600)
        self.server = OfflineServer()
        self.access = ACTIVATION["Access"](self.options, run=self.server.run)

    def issue(self):
        return ACTIVATION["issue_activation"](self.options, self.access)

    def calls(self):
        return [call[0] for call in self.server.calls]

    def test_issue_writes_only_raw_code_at_mode_0600(self):
        previous = os.umask(0o777)
        try:
            receipt = self.issue()
        finally:
            os.umask(previous)
        self.assertNotIn(TOKEN, str(receipt))
        self.assertEqual(receipt["id"], ID)
        self.assertEqual(self.options.out.read_bytes(), TOKEN.encode() + b"\n")
        self.assertEqual(stat.S_IMODE(self.options.out.stat().st_mode), 0o600)
        self.assertTrue(self.server.label.startswith(self.options.label + " ["))
        _, arguments, argv, kwargs = self.server.calls[-1]
        self.assertEqual(arguments, [f"--label={self.server.label}"])
        self.assertIn("StrictHostKeyChecking=yes", argv)
        self.assertIn("-T", argv)
        self.assertNotIn(TOKEN, str(argv))
        self.assertEqual(kwargs["stdout"], subprocess.PIPE)
        self.assertEqual(kwargs["stderr"], subprocess.PIPE)
        self.assertEqual(self.calls(), ["issue"])

    def test_existing_file_dangling_link_and_non_txt_refused_before_issue(self):
        self.options.out.write_text("原文件")
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "输出路径已存在"):
            self.issue()
        self.assertEqual(self.options.out.read_text(), "原文件")
        self.options.out.unlink()
        self.options.out.symlink_to("missing")
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "输出路径已存在"):
            self.issue()
        self.assertTrue(self.options.out.is_symlink())
        self.options.out = self.options.out.with_suffix(".zip")
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "新的 TXT"):
            self.issue()
        self.assertEqual(self.calls(), [])

    def test_publicly_writable_output_directory_rejected_before_issue(self):
        self.directory.chmod(0o777)
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "仅当前用户可写"):
            self.issue()
        self.assertEqual(self.calls(), [])

    def test_personal_race_uses_personal_revoke_and_preserves_competing_file(self):
        self.server.after_issue = lambda: self.options.out.write_text("并发创建的文件")
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "已核实撤销 " + ID):
            self.issue()
        self.assertEqual(self.options.out.read_text(), "并发创建的文件")
        self.assertEqual(self.calls(), ["issue", "revoke"])

    def test_partial_write_cleans_and_revokes(self):
        write = os.write
        with patch.object(os, "write", lambda fd, data: write(fd, data[:4])):
            with self.assertRaisesRegex(ACTIVATION["IssueError"], "已核实撤销 " + ID) as raised:
                self.issue()
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.calls(), ["issue", "revoke"])
        self.assertFalse(self.options.out.exists())

    def test_lost_issue_reply_reconciles_by_label(self):
        self.server.lose_issue_receipt = True
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "已核实撤销 " + ID) as raised:
            self.issue()
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.calls(), ["issue", "list", "revoke"])
        self.assertFalse(self.options.out.exists())

    def test_failed_revoke_reports_unconfirmed_without_token(self):
        self.server.allow_revoke = False
        with patch.object(os, "fsync", side_effect=OSError(TOKEN)):
            with self.assertRaisesRegex(ACTIVATION["IssueError"], "撤销未确认.*" + ID) as raised:
                self.issue()
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertFalse(self.options.out.exists())
        self.assertEqual(self.calls(), ["issue", "revoke", "list"])

    def test_wrong_revoke_reply_requires_list_readback(self):
        self.server.lose_revoke_receipt = True
        with patch.object(os, "fsync", side_effect=OSError("合成写入错误")):
            with self.assertRaisesRegex(ACTIVATION["IssueError"], "已核实撤销 " + ID):
                self.issue()
        self.assertEqual(self.calls(), ["issue", "revoke", "list"])

    def test_issue_cli_prints_only_safe_metadata(self):
        common = ["--host", self.options.host, "--key", str(self.options.key), "--known-hosts", str(self.options.known_hosts)]
        argv = [str(SCRIPT), "issue", *common, "--label", self.options.label, "--out", str(self.options.out)]
        output = io.StringIO()
        with patch.object(sys, "argv", argv), redirect_stdout(output), patch.object(ACTIVATION["signal"], "signal"):
            ACTIVATION["main"](lambda _: self.access)
        self.assertNotIn(TOKEN, output.getvalue())
        self.assertEqual(json.loads(output.getvalue()), {"id": ID, "label": self.server.label, "file": str(self.options.out)})
        self.assertEqual(self.calls(), ["issue"])

    def test_permanent_cli_issues_only_on_permanent_receipt(self):
        self.server.expires_at = 9_007_199_254_740_991
        argv = [str(SCRIPT), "issue", "--permanent", "--host", self.options.host, "--key", str(self.options.key),
                "--known-hosts", str(self.options.known_hosts), "--label", self.options.label,
                "--out", str(self.options.out)]
        output = io.StringIO()
        with patch.object(sys, "argv", argv), redirect_stdout(output), patch.object(ACTIVATION["signal"], "signal"):
            ACTIVATION["main"](lambda _: self.access)
        self.assertEqual(self.calls(), ["issue"])
        self.assertEqual(self.server.calls[0][1], [f"--label={self.server.label}", "--permanent"])
        self.assertEqual(json.loads(output.getvalue()), {"id": ID, "label": self.server.label, "file": str(self.options.out)})
        self.assertEqual(self.options.out.read_bytes(), TOKEN.encode() + b"\n")
        self.assertEqual(stat.S_IMODE(self.options.out.stat().st_mode), 0o600)

    def test_permanent_request_revokes_valid_timed_receipt_without_writing_code(self):
        self.options.permanent = True
        with self.assertRaisesRegex(ACTIVATION["IssueError"], "未确认永久有效") as raised:
            self.issue()
        self.assertIn("已核实撤销 " + ID, str(raised.exception))
        self.assertNotIn(TOKEN, str(raised.exception))
        self.assertEqual(self.calls(), ["issue", "revoke"])
        self.assertEqual(self.server.revoked, self.server.now)
        self.assertFalse(self.options.out.exists())


@unittest.skipUnless(sys.platform == "darwin", "Finder 启动器使用 macOS zsh")
class DeviceLauncherTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory(prefix="issue-device-")
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name).resolve()
        self.launcher = self.root / LAUNCHER.name
        reveal = self.root / "reveal fixture"
        self.revealed = self.root / "revealed.json"
        reveal.write_text(f"#!/usr/bin/python3\nimport json, sys\nfrom pathlib import Path\n"
                          f"Path({str(self.revealed)!r}).write_text(json.dumps(sys.argv[1:]))\n")
        reveal.chmod(0o700)
        source = LAUNCHER.read_text()
        self.assertEqual(source.count('"/usr/bin/open"'), 1)
        self.launcher.write_text(source.replace('"/usr/bin/open"', repr(str(reveal))))

        self.received = self.root / "issue-arguments.json"
        issuer = self.root / "project with spaces" / "scripts/issue-activation.py"
        issuer.parent.mkdir(parents=True)
        issuer.write_text(f"""import json, sys
from pathlib import Path
arguments = sys.argv[1:]
Path({str(self.received)!r}).write_text(json.dumps(arguments))
output = Path(arguments[arguments.index('--out') + 1])
output.write_text({TOKEN!r} + '\\n')
output.chmod(0o600)
print(json.dumps({{'file': str(output), 'id': {ID!r}, 'extra': {TOKEN!r}}}))
""")
        self.config = self.root / "issue-device.json"
        self.config.write_text(json.dumps({"project_dir": str(issuer.parents[1]), "host": "ubuntu@192.0.2.30",
                                           "known_hosts": str(self.root / "known hosts"), "key": str(self.root / "key"),
                                           "output_dir": str(self.root), "port": 2202}))
        self.config.chmod(0o600)

    def launch(self, note):
        process, terminal = pty.fork()
        if process == 0:
            os.execv("/bin/zsh", ["/bin/zsh", str(self.launcher)])
        chunks = []
        exit_status = None
        try:
            os.write(terminal, note.encode() + b"\n")
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                ready, _, _ = select.select([terminal], [], [], deadline - time.monotonic())
                if not ready:
                    break
                try:
                    data = os.read(terminal, 4096)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    data = b""
                if not data:
                    _, exit_status = os.waitpid(process, 0)
                    break
                chunks.append(data)
        finally:
            os.close(terminal)
            if exit_status is None:
                os.kill(process, signal.SIGKILL)
                os.waitpid(process, 0)
        self.assertIsNotNone(exit_status, "双击模板未退出")
        return os.waitstatus_to_exitcode(exit_status), b"".join(chunks).decode()

    def test_confirmed_note_issues_once_and_reveals_only_result_file(self):
        code, output = self.launch("收件人 Windows $(offline)")
        self.assertEqual(code, 0, output)
        self.assertNotIn(TOKEN, output)
        self.assertIn(ID, output)
        received = json.loads(self.received.read_text())
        self.assertIn("--label=收件人 Windows $(offline)", received)
        self.assertIn("2202", received)
        self.assertNotIn("--permanent", received)
        destination = Path(received[received.index("--out") + 1])
        self.assertRegex(destination.name, r"^AI-Ocean-激活码-\d{8}-\d{6}-\d{6}\.txt$")
        self.assertEqual(self.root, destination.parent)
        self.assertEqual(json.loads(self.revealed.read_text()), ["-R", str(destination)])

    def test_blank_note_cancels_without_running_issuer_or_finder(self):
        code, output = self.launch("  ")
        self.assertEqual(code, 0, output)
        self.assertIn("已取消", output)
        self.assertFalse(self.received.exists())
        self.assertFalse(self.revealed.exists())

    def test_public_or_linked_config_rejected_before_running_issuer(self):
        self.config.chmod(0o644)
        code, output = self.launch("合成设备")
        self.assertEqual(code, 1, output)
        self.assertFalse(self.received.exists())
        replacement = self.config.with_name("other.json")
        self.config.chmod(0o600)
        self.config.rename(replacement)
        self.config.symlink_to(replacement)
        code, output = self.launch("合成设备")
        self.assertEqual(code, 1, output)
        self.assertFalse(self.received.exists())


if __name__ == "__main__":
    unittest.main()
