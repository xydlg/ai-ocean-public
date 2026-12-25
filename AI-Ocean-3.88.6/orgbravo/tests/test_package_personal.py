"""用独立临时仓库和合成邀请检查个人包、通用包与前台启动。"""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import pty
import runpy
import signal
import shutil
import stat
import subprocess
import struct
import sys
import tempfile
import time
import unittest
from zipfile import ZipFile


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/package-personal.py"
TOKEN = "f" * 42 + "A"
PACKAGER = runpy.run_path(str(SCRIPT))
FAKE_NODE = b"""#!/bin/sh
printf '%s\\n' "$AI_OCEAN_STANDALONE" "$1" "$PWD" "$0" "${NODE_OPTIONS-unset}" "${NODE_PATH-unset}" > "$STARTED"
trap 'printf "%s\\n" closed > "$STOPPED"; exit 0' TERM
while :; do sleep 0.05; done
"""
PAYLOAD = {
    "src/standalone/client.mjs": b"// synthetic client\n",
    "src/standalone/local.js": b"// synthetic browser bootstrap\n",
    "src/standalone/辅助 模块.mjs": b"// synthetic unicode module\n",
    "src/simple/web/index.html": b"<!doctype html>\n",
    "src/simple/web/app.js": b"// synthetic workbench\n",
    "src/simple/web/style.css": b"/* synthetic styles */\n",
    "src/dashboard/web/media/example.jpg": b"synthetic media\n",
}
for directory, modules in PACKAGER["SOURCE_MODULES"].items():
    for module in sorted(modules or {"production.mjs"}):
        PAYLOAD.setdefault(f"{directory}/{module}", b"// synthetic module\n")
for directory in PACKAGER["SUPPORT_SCRIPTS"]:
    PAYLOAD[f"{directory}/production.mjs"] = b"// synthetic component\n"
for directory in PACKAGER["HELP_DIRS"]:
    PAYLOAD[f"{directory}/SKILL.md"] = b"Synthetic instructions\n"
for name in PACKAGER["SOURCE_FILES"]:
    PAYLOAD[name] = b"synthetic resource\n"
for name in PACKAGER["BROWSER_FILES"]:
    PAYLOAD[f"deploy/ubuntu-center/browser/{name}"] = b"// synthetic adapter\n"
PAYLOAD["scripts/dashboard-launch-check.mjs"] = b"// synthetic health check\n"

RUNTIME_FILES = {
    "darwin-arm64/bin/node": FAKE_NODE,
    "darwin-arm64/LICENSE": b"synthetic arm64 license\n",
    "darwin-x64/bin/node": FAKE_NODE,
    "darwin-x64/LICENSE": b"synthetic x64 license\n",
    "win-x64/node.exe": b"synthetic win-x64 runtime\n",
    "win-x64/LICENSE": b"synthetic Windows license\n",
}
PLAYWRIGHT = {
    "package.json": b'{"name":"playwright-core"}',
    **{name: b"synthetic browser dependency\n" for name in PACKAGER["PLAYWRIGHT_FILES"]},
    **{f"{directory}/production.js": b"// synthetic browser driver\n"
       for directory in PACKAGER["PLAYWRIGHT_DIRECTORIES"]},
}
APP_RESOURCES = "AI-Ocean.app/Contents/Resources/"
MAC_LAUNCHER = "AI-Ocean.app/Contents/MacOS/AI-Ocean"
WINDOWS_LAUNCHER = "AI-Ocean.exe"


class PackagePersonalTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(prefix="personal-package-")
        self.addCleanup(fixture.cleanup)
        self.home = Path(fixture.name).resolve()
        self.repo = self.home / "临时 源码"
        self.runtime = self.home / "合成 运行时"
        self.output = self.home / "个人 & 工作台.zip"
        self.script = self.repo / "scripts/package-personal.py"
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.script)
        self.go = self.home / "build-tools/go/bin/go"
        self.playwright = self.home / "playwright-core"
        for base, contents in ((self.repo, PAYLOAD), (self.runtime, RUNTIME_FILES), (self.playwright, PLAYWRIGHT)):
            for name, data in contents.items():
                self.write(base / name, data)
        for name in ("LICENSE", "PATENTS"):
            self.write(self.go.parent.parent / name, b"synthetic Go notice\n")
        self.write(self.go, b"""#!/bin/sh
while [ "$#" -gt 0 ]; do
    if [ "$1" = -o ]; then printf 'MZ synthetic launcher' > "$2"; exit; fi
    shift
done
exit 1
""")
        self.go.chmod(0o700)
        for filename in ("macos.m", "windows.go"):
            source = SCRIPT.parent.parent / "deploy/standalone-launcher" / filename
            self.write(self.repo / "deploy/standalone-launcher" / filename, source.read_bytes())
        self.invite = {
            "id": "aaaaaaaa-0000-4000-8000-000000000803",
            "token": TOKEN,
            "expiresAt": time.time_ns() // 1_000_000 + 60 * 60 * 1000,
        }

    def write(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def command(self, *, runtime=None, output=None, platform="windows", go=None, universal=False):
        command = [sys.executable, "-I", str(self.script), "--runtime-dir", str(runtime or self.runtime),
                   "--playwright-core", str(self.playwright), "--platform", platform,
                   "--go", str(go or self.go), "--out", str(output or self.output)]
        if universal:
            command.append("--universal")
        return command

    def invoke(self, *, input_data=None, **options):
        if input_data is None:
            input_data = json.dumps(self.invite).encode("utf-8") + b"\n"
        return subprocess.run(self.command(**options), input=input_data, capture_output=True,
                              cwd=self.home, timeout=60)

    def assert_clean(self, root=None):
        self.assertEqual(list((root or self.home).glob(".ai-ocean-public-personal-*")), [])

    def assert_rejected(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertNotIn(TOKEN.encode("ascii"), result.stderr)
        self.assertNotIn(self.invite["id"].encode("ascii"), result.stderr)
        self.assertNotIn(b"Traceback", result.stderr)
        self.assert_clean()

    def test_archive_contains_only_deliverables_with_private_modes(self):
        for name in ("src/standalone/.hidden.mjs", "src/standalone/client.test.mjs", "src/standalone/client.spec.mjs",
                     "src/standalone/local.json", "src/distribution/server.mjs", "src/personal/shared.mjs",
                     "src/simple/shared-center-access.mjs", "src/simple/collector-server.mjs",
                     "deploy/ubuntu-center/browser/test-runtime.mjs", "deploy/ubuntu-center/browser/worker.service",
                     "personal-invite.json", "universal.json", "secret.env"):
            self.write(self.repo / name, b"unrelated synthetic data\n")
        self.write(self.runtime / "win-x64/npm.cmd", b"unrelated npm stub\n")
        self.write(self.playwright / "lib/tests/fixture.js", b"unrelated test fixture\n")
        result = self.invoke()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o600)
        expected = {
            **PAYLOAD,
            **{f"node_modules/playwright-core/{name}": data for name, data in PLAYWRIGHT.items()},
            **{f"runtime/{name}": data for name, data in RUNTIME_FILES.items() if name.startswith("win-")},
            **{f"runtime/Go-{name}.txt": b"synthetic Go notice\n" for name in ("LICENSE", "PATENTS")},
        }
        with ZipFile(self.output) as archive:
            self.assertCountEqual(archive.namelist(), [*expected, WINDOWS_LAUNCHER, "使用说明.txt", "personal-invite.json"])
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.comment, b"")
            for name, data in expected.items():
                self.assertEqual(archive.read(name), data)
            self.assertEqual(json.loads(archive.read("personal-invite.json")), self.invite)
            self.assertEqual(stat.S_IMODE(archive.getinfo("personal-invite.json").external_attr >> 16), 0o600)
            self.assertEqual(stat.S_IMODE(archive.getinfo("runtime/win-x64/node.exe").external_attr >> 16), 0o700)
            for name in archive.namelist():
                if name != "personal-invite.json":
                    self.assertNotIn(TOKEN.encode("ascii"), archive.read(name))
            for term in (WINDOWS_LAUNCHER, "ChatGPT", "已开启的广告继续投放"):
                self.assertIn(term, archive.read("使用说明.txt").decode("utf-8"))
        self.assert_clean()

    def test_universal_package_does_not_read_stdin_or_include_an_invite(self):
        self.write(self.repo / "personal-invite.json", json.dumps(self.invite).encode("utf-8"))
        self.write(self.repo / "universal.json", b'{"version":99}')
        read_end, write_end = os.pipe()
        try:
            result = subprocess.run(self.command(universal=True), stdin=read_end, capture_output=True, timeout=30)
        finally:
            os.close(write_end)
            os.close(read_end)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o600)
        with ZipFile(self.output) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.read("universal.json"), b'{"version":1}')
            self.assertNotIn("personal-invite.json", archive.namelist())
            self.assertEqual(archive.read("src/standalone/local.js"), PAYLOAD["src/standalone/local.js"])
            self.assertEqual(archive.read("src/standalone/client.mjs"), PAYLOAD["src/standalone/client.mjs"])
            for name in archive.namelist():
                self.assertNotIn(TOKEN.encode("ascii"), archive.read(name))
            instructions = archive.read("使用说明.txt").decode("utf-8")
            self.assertIn("首次启动请按应用提示完成数据授权", instructions)
            self.assertIn("已内置数据服务器地址", instructions)
            self.assertNotIn("一次性个人邀请", instructions)
        self.assert_clean()

    def test_invitation_must_be_a_single_current_receipt(self):
        line = json.dumps(self.invite).encode("utf-8")
        malformed = [
            b"", b"\xff", b" " * 4097, line + b"\n\n", line + b"\n" + line,
            json.dumps(self.invite, indent=2).encode("utf-8"),
            line[:-1] + b', "id":"aaaaaaaa-0000-4000-8000-000000000803"}',
            line[:-1] + b', "extra":1}',
        ]
        for change in (
            {"id": "not-an-id"}, {"id": self.invite["id"].upper()},
            {"token": TOKEN + "A"}, {"token": TOKEN[:-1] + "B"}, {"token": TOKEN[:-1] + ";"},
            {"expiresAt": True}, {"expiresAt": float(self.invite["expiresAt"])},
            {"expiresAt": "2100-01-01"}, {"expiresAt": 1}, {"expiresAt": 2**53},
        ):
            malformed.append(json.dumps({**self.invite, **change}).encode("utf-8"))
        for index, data in enumerate(malformed):
            with self.subTest(case=index):
                self.assert_rejected(self.invoke(input_data=data))
                self.assertFalse(self.output.exists())
        result = self.invoke(input_data=line + b"\r\n")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_terminal_input_is_rejected_without_reading(self):
        master, slave = pty.openpty()
        try:
            result = subprocess.run(self.command(), stdin=slave, capture_output=True, timeout=10)
        finally:
            os.close(slave)
            os.close(master)
        self.assert_rejected(result)
        self.assertFalse(self.output.exists())

    def test_missing_and_unsafe_members_fail_without_publishing(self):
        member = self.repo / "src/standalone/client.mjs"
        member.unlink()
        result = self.invoke()
        self.assert_rejected(result)
        self.assertIn(b"client.mjs", result.stderr)
        self.assertFalse(self.output.exists())

        outside = self.home / "outside-source"
        outside.write_bytes(b"synthetic outside data")
        member.symlink_to(outside)
        self.assert_rejected(self.invoke())
        self.assertFalse(self.output.exists())

        member.unlink()
        member.write_bytes(PAYLOAD["src/standalone/client.mjs"])
        license_file = self.runtime / "win-x64/LICENSE"
        license_file.unlink()
        os.mkfifo(license_file)
        self.assert_rejected(self.invoke())
        self.assertFalse(self.output.exists())

        license_file.unlink()
        license_file.write_bytes(RUNTIME_FILES["win-x64/LICENSE"])
        runtime_alias = self.home / "runtime-alias"
        runtime_alias.symlink_to(self.runtime, target_is_directory=True)
        self.assert_rejected(self.invoke(runtime=runtime_alias))
        self.assertFalse(self.output.exists())

        web = self.repo / "src/simple/web"
        web.rename(self.home / "outside-web")
        web.symlink_to(self.home / "outside-web", target_is_directory=True)
        self.assert_rejected(self.invoke())
        self.assertFalse(self.output.exists())

    def test_cross_platform_archive_rejects_unsafe_module_names(self):
        for filename in ("bad:name.mjs", "console\\test.mjs", "CON.part.mjs"):
            path = self.repo / "src/standalone" / filename
            with self.subTest(filename=filename):
                path.write_bytes(b"// synthetic module\n")
                self.assert_rejected(self.invoke())
                self.assertFalse(self.output.exists())
                path.unlink()

    def test_unsafe_output_path_does_not_change_other_files(self):
        self.output.write_bytes(b"existing synthetic ZIP")
        self.assert_rejected(self.invoke())
        self.assertEqual(self.output.read_bytes(), b"existing synthetic ZIP")

        self.output.unlink()
        target = self.home / "absent"
        self.output.symlink_to(target)
        self.assert_rejected(self.invoke())
        self.assertTrue(self.output.is_symlink())
        self.assertFalse(target.exists())

        directory = self.home / "private"
        directory.mkdir(mode=0o700)
        alias = self.home / "output-alias"
        alias.symlink_to(directory, target_is_directory=True)
        self.assert_rejected(self.invoke(output=alias / "new.zip"))
        self.assertEqual(list(directory.iterdir()), [])
        self.assert_rejected(self.invoke(output=directory / ".." / "new.zip"))
        self.assert_rejected(self.invoke(output=Path("relative.zip")))
        directory.chmod(0o770)
        self.assert_rejected(self.invoke(output=directory / "new.zip"))
        self.assertEqual(list(directory.iterdir()), [])

    def test_concurrent_packagers_publish_only_one_archive(self):
        second_invite = {**self.invite, "token": "b" * 42 + "A"}
        inputs = [json.dumps(invite).encode("ascii") for invite in (self.invite, second_invite)]
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda data: self.invoke(input_data=data), inputs))
        self.assertCountEqual([result.returncode for result in results], [0, 1])
        successful = results.index(next(result for result in results if result.returncode == 0))
        with ZipFile(self.output) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.read("personal-invite.json").strip(), json.dumps(
                json.loads(inputs[successful]), separators=(",", ":")).encode("ascii"))
        for result in results:
            self.assertNotIn(second_invite["token"].encode("ascii"), result.stderr + result.stdout)
        self.assert_clean()

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("xcrun"), "needs macOS build tools")
    def test_universal_mac_package_places_marker_in_signed_app_resources(self):
        result = subprocess.run(self.command(platform="mac", universal=True), stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        with ZipFile(self.output) as archive:
            self.assertEqual(archive.read(APP_RESOURCES + "universal.json"), b'{"version":1}')
            self.assertNotIn(APP_RESOURCES + "personal-invite.json", archive.namelist())
        destination = self.home / "universal-app"
        subprocess.run(["/usr/bin/ditto", "-x", "-k", self.output, destination], check=True, capture_output=True)
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", destination / "AI-Ocean.app"],
                       check=True, capture_output=True)

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("xcrun"), "needs macOS build tools")
    def test_mac_app_is_universal_signed_and_has_its_own_payload(self):
        result = self.invoke(platform="mac")
        self.assertEqual(result.returncode, 0, result.stderr)
        destination = self.home / "解压 空格 & $quotes !"
        with ZipFile(self.output) as archive:
            self.assertIsNone(archive.testzip())
            names = set(archive.namelist())
            self.assertIn(MAC_LAUNCHER, names)
            self.assertNotIn(WINDOWS_LAUNCHER, names)
            self.assertIn(APP_RESOURCES + "runtime/darwin-arm64/bin/node", names)
            self.assertIn(APP_RESOURCES + "runtime/darwin-x64/bin/node", names)
            self.assertNotIn(APP_RESOURCES + "runtime/win-x64/node.exe", names)
            self.assertEqual(json.loads(archive.read(APP_RESOURCES + "personal-invite.json")), self.invite)
        subprocess.run(["/usr/bin/ditto", "-x", "-k", self.output, destination], check=True, capture_output=True)
        app = destination / "AI-Ocean.app"
        launcher = destination / MAC_LAUNCHER
        self.assertEqual(stat.S_IMODE(launcher.stat().st_mode), 0o755)
        arches = subprocess.check_output(["/usr/bin/lipo", "-archs", launcher]).decode().split()
        self.assertCountEqual(arches, ["arm64", "x86_64"])
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], check=True, capture_output=True)
        if not os.environ.get("AI_OCEAN_TEST_MAC_WINDOW"):
            return

        started = self.home / "started"
        stopped = self.home / "stopped"
        environment = {**os.environ, "STARTED": str(started), "STOPPED": str(stopped),
                       "NODE_OPTIONS": "--require=unused.cjs", "NODE_PATH": "unused-node-path"}
        launched = subprocess.Popen([launcher], cwd=self.home, env=environment)
        try:
            deadline = time.monotonic() + 8
            while not started.exists() and time.monotonic() < deadline and launched.poll() is None:
                time.sleep(0.05)
            root = destination / APP_RESOURCES
            architecture = "darwin-arm64" if os.uname().machine == "arm64" else "darwin-x64"
            self.assertEqual(started.read_text().splitlines(), [
                "1", str(root / "src/standalone/client.mjs"), str(root),
                str(root / "runtime" / architecture / "bin/node"), "unset", "unset",
            ])
            launched.send_signal(signal.SIGTERM)
            self.assertEqual(launched.wait(timeout=8), 0)
            self.assertEqual(stopped.read_text().strip(), "closed")
        finally:
            if launched.poll() is None:
                launched.send_signal(signal.SIGTERM)
                launched.wait(timeout=8)

    @unittest.skipUnless(PACKAGER["BUNDLED_GO"].is_file() or shutil.which("go"), "needs local Go toolchain")
    def test_windows_launcher_is_a_reproducible_x64_console_executable(self):
        go = PACKAGER["BUNDLED_GO"] if PACKAGER["BUNDLED_GO"].is_file() else shutil.which("go")
        result = self.invoke(go=go)
        self.assertEqual(result.returncode, 0, result.stderr)
        another = self.home / "repeat.zip"
        result = self.invoke(go=go, output=another)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output.read_bytes(), another.read_bytes())
        with ZipFile(self.output) as archive:
            executable = archive.read(WINDOWS_LAUNCHER)
        self.assertEqual(executable[:2], b"MZ")
        pe_offset = struct.unpack_from("<I", executable, 0x3c)[0]
        self.assertEqual(executable[pe_offset:pe_offset + 6], b"PE\x00\x00\x64\x86")
        self.assertEqual(struct.unpack_from("<H", executable, pe_offset + 24 + 68)[0], 3)


if __name__ == "__main__":
    unittest.main()
