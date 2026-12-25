"""Run the repository's Node and Python tests inside a disposable macOS sandbox."""

import argparse
from contextlib import contextmanager
import errno
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import sysconfig
import tempfile
import time


SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
SANDBOX = Path("/usr/bin/sandbox-exec")
MACH_O = {"feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"}
NGINX_TEST = Path("tests/orgbravo-deploy.test.mjs")
DEVICE_IMPORT_TEST = Path("tests/orgbravo-import.test.mjs")
NODE_PATTERNS = ("tests/*.test.mjs", "skills/*/tests/*.test.mjs", "support/*/tests/*.test.mjs")
SOURCE_TREES = ("src", "scripts", "tests", "skills", "support", "deploy/closed-ad-relay", "deploy/live-room-reader")
SOURCE_EXTENSIONS = {".py", ".mjs", ".cjs", ".js", ".html", ".css"}
ENTRY_POINTS = ("打开投放看板.command", "体验企业乙2.0.command", "导入企业乙设备.command")
ORGBRAVO_DEPLOY_FILES = (
    "config.json.example", "nginx-location.conf.example", "ai-ocean-orgbravo-v2.service",
    "ai-ocean-orgbravo-v2.service.d/10-orgbravo.conf.example", "ops/render-gateway.py", "ops/verify-state.py",
)
RESOURCES = {
  'skills/orgbravo-experience/SKILL.md',
    "src/dashboard/web/media/dashboard-demo.jpg", "src/dashboard/web/media/dashboard-demo.mp4",
    "support/oceanengine-ad-monitor-egolite/defaults.json",
    "support/oceanengine-ad-monitor-egolite-02e/assets/session-card.json",
}
PRIVATE_DIRS = {"node_modules", "__pycache__", "reports", "outputs", "runtime-data", "state",
                "credentials", "secrets", "grants", "oceanengine-ad-monitor", "oceanengine-ad-monitor-public", "oceanengine-ad-replicate"}


@contextmanager
def test_directory():
    # Short paths fit sockaddr_un. A quitting Chrome helper can briefly create
    # another temporary file after the Node runner has handled SIGINT.
    directory = Path(tempfile.mkdtemp(prefix="oe-test-", dir="/private/tmp"))
    try:
        yield directory
    finally:
        for attempt in range(7):
            try:
                shutil.rmtree(directory)
                break
            except OSError as error:
                if not directory.exists():
                    break
                if error.errno not in {errno.ENOENT, errno.ENOTEMPTY, errno.EBUSY} or attempt == 6:
                    raise
                time.sleep(0.05 * 2**attempt)


def copy_sources(destination):
    # Work with the current checkout, including uncommitted tests. Never stage local state or links.
    for tree in SOURCE_TREES:
        start = ROOT / tree
        if start.is_symlink() or not start.is_dir():
            raise ValueError(f"源码目录必须是仓库内的普通目录：{tree}")
        for directory, dirs, files in os.walk(start):
            parent = Path(directory)
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in PRIVATE_DIRS
                       and not (parent / d).is_symlink()]
            for name in files:
                path = parent / name
                relative = path.relative_to(ROOT)
                if name.startswith(".") or path.is_symlink():
                    continue
                unit = tree == "deploy/live-room-reader" and path.suffix in {".service", ".socket"}
                if (not unit and path.suffix not in SOURCE_EXTENSIONS and relative.as_posix() not in RESOURCES
                        and name not in {"SKILL.md", "USAGE.md"}):
                    continue
                if not path.is_file():
                    raise ValueError(f"测试源码必须是普通文件：{relative}")
                target = destination / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
    installer = ROOT / "install.py"
    if installer.is_symlink() or not installer.is_file():
        raise ValueError("缺少仓库内的 install.py")
    shutil.copyfile(installer, destination / "install.py")
    for name in ENTRY_POINTS:
        launcher = ROOT / name
        if launcher.is_symlink() or not launcher.is_file() or not (launcher.stat().st_mode & stat.S_IXUSR):
            raise ValueError(f"看板启动器必须是可执行的普通文件：{name}")
        shutil.copy(launcher, destination / name)
    deploy = Path("deploy/orgbravo-v2")
    for directory in (ROOT / deploy.parent, ROOT / deploy):
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError("企业乙部署样例目录必须是普通目录")
    for name in ORGBRAVO_DEPLOY_FILES:
        example = ROOT / deploy / name
        if example.parent.is_symlink() or not example.parent.is_dir():
            raise ValueError(f"企业乙部署样例目录必须是普通目录：{(deploy / name).parent}")
        if example.is_symlink() or not example.is_file() or example.stat().st_nlink != 1:
            raise ValueError(f"企业乙部署样例必须是普通文件：{deploy / name}")
        target = destination / deploy / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(example, target)


def node_runner(concurrency):
    return ["node", "--test", f"--test-concurrency={concurrency}", "--test-reporter=tap"]


def plans(source, mode, requested, concurrency):
    files = [p.relative_to(source) for pat in NODE_PATTERNS for p in sorted(source.glob(pat))]
    suites = [Path("deploy/closed-ad-relay"), Path("deploy/live-room-reader")]
    for group in ("skills", "support"):
        for directory in sorted(source.glob(group + "/*/tests")):
            if directory.is_dir() and any(p.is_file() for p in directory.rglob("test_*.py")):
                suites.append(directory.relative_to(source))
    selected = [Path(p) for p in requested]
    if selected and mode not in {"node", "python"}:
        raise ValueError("选择具体文件时请指定 node 或 python")
    if mode in {"all", "node"}:
        if not files or any(p not in files for p in selected):
            raise ValueError("Node 文件须是 README 测试范围内的仓库相对路径")
        inputs = selected or files
        runner = node_runner(concurrency)
        if "NGINX_BIN" in os.environ and NGINX_TEST in inputs:
            yield "Node · 企业乙 Nginx 网关", [*runner, str(NGINX_TEST)]
            inputs = [path for path in inputs if path != NGINX_TEST]
        if DEVICE_IMPORT_TEST in inputs:
            yield "Node · 企业乙设备导入", [*runner, str(DEVICE_IMPORT_TEST)]
            inputs = [path for path in inputs if path != DEVICE_IMPORT_TEST]
        if inputs:
            yield f"Node · {len(inputs)} 个测试文件", [*runner, *map(str, inputs)]
    if mode in {"all", "python"}:
        for entry in selected or suites:
            suite, pattern = entry, "test_*.py"
            if entry not in suites:
                if entry.parent not in suites or not entry.match(pattern) or not (source / entry).is_file():
                    raise ValueError("Python 目标须是 README 范围内的测试目录或 test_*.py 文件")
                suite, pattern = entry.parent, entry.name
            yield f"Python · {entry}", ["python3", "-B", "-m", "unittest", "discover",
                                        "-s", str(suite), "-p", pattern]


def setup(base, node, python):
    runtime, binaries, source = (base / name for name in ("run", "bin", "src"))
    binaries.mkdir()
    source.mkdir()
    env = {"PATH": str(binaries), "LANG": "en_US.UTF-8", "TZ": "UTC",
           "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1",
           "OCEANENGINE_TEST_PROJECT_DIR": str(source)}
    for key, subdir in {"HOME": "home", "CODEX_HOME": "codex", "TMPDIR": "tmp",
                        "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data", "XDG_CACHE_HOME": "cache",
                        "XDG_RUNTIME_DIR": "ipc", "AI_OCEAN_DASHBOARD_DIR": "dashboard"}.items():
        directory = runtime / subdir
        directory.mkdir(mode=0o700, parents=True)
        env[key] = str(directory)
    for name, program in (("node", node), ("python3", python)):
        (binaries / name).symlink_to(program)
    audit = base / "guard.log"
    audit.touch(mode=0o600, exist_ok=False)
    guard = binaries / "ego-browser"
    guard.write_text("#!/usr/bin/env node\nrequire('node:fs').appendFileSync("
                     + repr(str(audit)) + ", 'blocked ego-browser\\n');\nprocess.exit(97);\n")
    guard.chmod(0o700)
    # This peer stands in for a host installation and credential. Never probe the actual ones.
    outside = base / "host-fixture"
    outside.mkdir()
    fixtures = {"secret": "synthetic credential\n", "ego-browser": "#!/usr/bin/env node\nprocess.exit(33);\n",
                "args.mjs": "process.exit(33);\n"}
    for name, content in fixtures.items():
        (outside / name).write_text(content)
    (outside / "ego-browser").chmod(0o700)
    copy_sources(source)
    return env, fixtures


def sandbox_command(base, node, python, packages, chrome, relay_enrollment=False, *, device_import=False):
    params = {"WORK": base / "run", "BIN": base / "bin", "SOURCE": base / "src", "AUDIT": base / "guard.log",
              "NODE": node, "PYTHON": python, "STDLIB": Path(sysconfig.get_path("stdlib")).resolve(),
              "PYAPP": Path(sys.base_prefix) / "Resources/Python.app/Contents/MacOS/Python",
              "PYFRAMEWORK": Path(sys.base_prefix) / (sysconfig.get_config_var("PYTHONFRAMEWORK") or "Python")}
    # SBPL paths are passed as data, including paths containing spaces, quotes or non-ASCII text.
    policy = (SCRIPTS / "offline-tests.sb").read_text()
    if device_import:
        policy += '\n(allow file-read* file-map-executable process-exec* (literal "/bin/zsh"))'
    elif relay_enrollment:
        # Validate fixture public keys on stdin and test the generated login shell.
        # macOS /bin/sh executes /bin/bash in POSIX mode.
        policy += '\n(allow file-read* file-map-executable process-exec* (literal "/usr/bin/ssh-keygen") (literal "/bin/bash"))'
    for index, path in enumerate(packages):
        key = f"PACKAGE{index}"
        params[key] = path
        policy += f'\n(allow file-read* file-map-executable (subpath (param "{key}")))'
    if chrome:
        app = Path("/Applications/Google Chrome.app")
        if not (app / "Contents/MacOS/Google Chrome").is_file():
            raise ValueError("Playwright 已配置，缺少其 channel=chrome 使用的 Google Chrome.app")
        policy += (SCRIPTS / "offline-chrome.sb").read_text()
    args = [str(SANDBOX)]
    for key, value in params.items():
        args.extend(("-D", f"{key}={value}"))
    return [*args, "-p", policy]


def stage_nginx(value, base, profile, env):
    executable = Path(value)
    if (not executable.is_absolute() or executable.name != "nginx" or str(executable) != value or
            executable.resolve(strict=True) != executable or not os.access(executable, os.X_OK)):
        raise ValueError("NGINX_BIN 须指向无符号链接的 nginx 可执行文件绝对路径")
    limit = 128 * 1024 * 1024
    with os.fdopen(os.open(executable, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        unsafe = stat.S_ISUID | stat.S_ISGID | stat.S_IWGRP | stat.S_IWOTH
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid not in {0, os.geteuid()} or
                info.st_mode & unsafe or not 0 < info.st_size <= limit):
            raise ValueError("NGINX_BIN 的文件类型、权限、所有者或大小无效")
        contents = stream.read(info.st_size + 1)
        if (contents[:4].hex() not in MACH_O or len(contents) != info.st_size or
                os.fstat(stream.fileno()).st_ctime_ns != info.st_ctime_ns):
            raise ValueError("NGINX_BIN 必须是未被改写的 macOS 二进制文件")
    # 在只读工具目录运行副本，沙箱无须访问宿主安装路径。
    local = base / "bin/orgbravo/nginx"
    local.parent.mkdir(mode=0o700)
    with local.open("xb") as output:
        output.write(contents)
    local.chmod(0o500)
    try:
        version = subprocess.run([*profile, str(local), "-v"], cwd=base / "run", env=env,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("离线 Nginx 版本校验超时") from exc
    if version.returncode or not re.fullmatch(rb"nginx version: nginx/\d+\.\d+\.\d+(?: \([^)\r\n]+\))?", version.stderr.strip()):
        raise ValueError("NGINX_BIN 未通过沙箱内的 Nginx 版本校验")
    return local


def run(args):
    if sys.platform != "darwin" or not SANDBOX.is_file():
        raise ValueError("离线入口需要 macOS /usr/bin/sandbox-exec；此系统没有已验证的隔离后端，测试未启动")
    if not sys.flags.isolated or not sys.flags.no_site:
        raise ValueError("请使用 python3 -ISB scripts/test-offline.py（隔离启动器的 Python 环境）")
    found = shutil.which("node")
    if not found:
        raise ValueError("需要已安装的 Node.js 24.19.0")
    node, python = Path(found).resolve(), Path(sys.executable).resolve()
    if node.name != "node" or not node.is_file() or not re.fullmatch(r"python3(?:\.\d+)?", python.name):
        raise ValueError("请使用已安装的 Node 和 Python 可执行文件")
    with node.open("rb") as binary:
        if binary.read(4).hex() not in MACH_O:
            raise ValueError("PATH 中的 node 必须是可信 macOS Node.js 二进制，请将其 bin 目录加入 PATH")
    # -I excludes the script directory. Import only our trusted runner helper.
    sys.path.insert(0, str(SCRIPTS))
    from offline_deps import package_roots

    optional_env, packages = package_roots(ROOT, os.environ)
    with test_directory() as base:
        env, fixtures = setup(base, node, python)
        env.update(optional_env)
        if "PLAYWRIGHT_PATH" in optional_env:
            env.update(MAC_CHROMIUM_TMPDIR=env["TMPDIR"], CFFIXED_USER_HOME=env["HOME"],
                       OFFLINE_PLAYWRIGHT_PACKAGE=optional_env["PLAYWRIGHT_PATH"],
                       PLAYWRIGHT_PATH=str(base / "src/scripts/offline-playwright.cjs"))
        source, runtime, outside = base / "src", base / "run", base / "host-fixture"
        # Playwright's actionability checks depend on compositor frames. Share the
        # software renderer with one test file at a time, preserving each real deadline.
        concurrency = 1 if "PLAYWRIGHT_PATH" in optional_env else 3
        jobs = list(plans(source, args.mode, args.targets, concurrency))
        prefix = sandbox_command(base, node, python, packages, "PLAYWRIGHT_PATH" in optional_env)

        def invoke(command, profile=prefix):
            executable = node if command[0] == "node" else python
            nginx = None
            if "NGINX_BIN" in os.environ and command[-1] == str(NGINX_TEST):
                nginx = stage_nginx(os.environ["NGINX_BIN"], base, profile, env)
            try:
                environment = {**env, "NGINX_BIN": str(nginx)} if nginx else env
                return subprocess.run([*profile, str(executable), *command[1:]], cwd=source, env=environment,
                                      stdin=subprocess.DEVNULL, close_fds=True).returncode
            finally:
                if nginx:
                    nginx.unlink()
                    nginx.parent.rmdir()

        print("离线自检 · macOS Seatbelt / 临时源码、凭据夹具和运行目录", flush=True)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as host_ipc:
            host_ipc.bind(str(outside / "ipc"))
            host_ipc.listen(1)
            check = invoke(["node", "scripts/check-offline.mjs", str(outside), str(runtime)])
        audit = base / "guard.log"
        if check or not audit.is_file() or audit.read_text() != "blocked ego-browser\n":
            raise ValueError("隔离自检失败，未启动业务测试")
        audit.write_text("")
        for label, command in jobs:
            print(f"\n{label}", flush=True)
            enrollment = command[-4:-1] == ["-s", "deploy/closed-ad-relay", "-p"] and command[-1] in ("test_*.py", "test_install.py")
            profile = prefix
            if command == [*node_runner(concurrency), str(DEVICE_IMPORT_TEST)]:
                profile = sandbox_command(base, node, python, (), False, device_import=True)
            elif enrollment:
                profile = sandbox_command(base, node, python, packages, False, relay_enrollment=True)
            status = invoke(command, profile)
            if audit.stat().st_size:
                raise ValueError("离线守卫阻止了未模拟的 ego-browser 调用，测试失败")
            if status:
                return status if status > 0 else 128 - status
        if any((outside / key).read_text() != content for key, content in fixtures.items()):
            raise ValueError("沙箱外的模拟宿主夹具发生变化")
        print("离线验证通过 · 宿主夹具原样保留，业务测试命中默认 CLI 守卫 0 次", flush=True)
        return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", nargs="?", choices=("all", "node", "python", "check"), default="all")
    parser.add_argument("targets", nargs="*", metavar="REPO_RELATIVE_TEST")
    try:
        sys.exit(run(parser.parse_args()))
    except (OSError, ValueError) as exc:
        sys.exit(f"离线入口拒绝运行：{exc}")
