"""离线生成完整本地 1.01 看板的通用 ZIP 或个人邀请 ZIP。"""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from unicodedata import normalize
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).absolute().parents[1]
LAUNCHER = ROOT / "deploy/standalone-launcher"
BUNDLED_GO = Path.home() / ".local/share/ai-ocean/releases/desktop-build-go1.27.5/go/bin/go"
PLATFORM_RUNTIMES = {"mac": ("darwin-arm64", "darwin-x64"), "windows": ("win-x64",)}
RUNTIMES = {
    "darwin-arm64": "bin/node",
    "darwin-x64": "bin/node",
    "win-x64": "node.exe",
}
SOURCE_MODULES = {
    "src/standalone": {"client.mjs"},
    "src/simple": {"server.mjs"},
    "src/runtime": {"private-db.mjs"},
    "src/dashboard": {"chatgpt.mjs", "chatgpt-protocol.mjs"},
    "src/observation": set(),
    "src/delivery": set(),
    "src/knowledge": set(),
    "src/marketing": set(),
    "src/timeline": set(),
}
SUPPORT_SCRIPTS = (
    "support/oceanengine-ad-monitor-egolite/scripts",
    "support/oceanengine-ad-monitor-egolite-02e/scripts",
    "support/oceanengine-ad-monitor-egolite-03e/scripts",
    "support/oceanengine-ad-replicate-egolite/scripts",
    "skills/oceanengine-ad-control-01/scripts",
    "skills/oceanengine-ad-read-03/scripts",
)
SOURCE_FILES = (
    "src/personal/storage.mjs",
    "src/dashboard/ledger.py",
    "support/ego-cli.mjs",
    "support/oceanengine-ad-monitor-egolite/defaults.json",
    "support/oceanengine-ad-monitor-egolite/assets/report.html",
    "support/oceanengine-ad-monitor-egolite-02e/assets/session-card.json",
    "scripts/session-knowledge-bridge.mjs",
)
BROWSER_FILES = ("ipc.mjs", "page.mjs", "service.mjs", "worker.mjs", "workspaces.mjs")
HELP_DIRS = (
    "skills/oceanengine-ad-control-01",
    "skills/oceanengine-ad-create-01",
    "skills/oceanengine-ad-read-03",
)
PLAYWRIGHT_ROOT = "node_modules/playwright-core"
PLAYWRIGHT_FILES = (
    "LICENSE", "NOTICE", "README.md", "ThirdPartyNotices.txt", "browsers.json",
    "cli.js", "index.d.ts", "index.js", "index.mjs",
)
PLAYWRIGHT_DIRECTORIES = ("bin", "lib", "types")
GRANT_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
INVITE_TOKEN = re.compile(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")
WINDOWS_INVALID = re.compile(r'[<>:"/\\|?*\x00-\x1f\ud800-\udfff]')
WINDOWS_DEVICE = re.compile(r"(?:NUL|CON|PRN|AUX|COM[0-9¹²³]|LPT[0-9¹²³])", re.IGNORECASE)
INVITE_LIMIT = 4096
UNIVERSAL_MARKER = b'{"version":1}'

README = """AI-Ocean 1.01 独立客户端

{launch}
电脑需已安装 Chrome 或 Edge。应用自带 Node.js 和浏览器驱动。

{authorization}

请在本机看板绑定负责的主播和广告户，再在应用打开的独立 Chrome 或 Edge 登录本人的巨量账号。
ChatGPT 连接需在看板内发起并登录本人的账号。查看报表无需连接，使用 AI 会消耗本人 ChatGPT 额度。
本机有独立的台账和跨场经验。首次启动时尚未接入正式建单通道，也没有可执行的建单模板。
Ubuntu 仅返回订单汇总与巨量只读数据。看板、台账、ChatGPT 连接和巨量操作均由本机运行。
旧版逐方向授权依赖旧版 Python 环境，独立包只覆盖 1.01 主播场次的自主托管入口。

使用期间请保持应用运行。退出、休眠或关机会停止或中断本机的采集和托管。
平台上已开启的广告继续投放。需要停投时，请在巨量引擎核对并操作平台广告开关。
"""
PERSONAL_INSTRUCTIONS = """首次启动会自动兑换随包附带的一次性个人邀请。若同时收到 macOS 和 Windows 两份包，
请选择一台电脑激活。同一个邀请在任一台电脑兑换后，另一台电脑无法再用它激活。
邀请须在签发后 24 小时内兑换。兑换后设备会话有效 30 天。过期、被撤销或需要换电脑时，
请联系签发人取得新的邀请。"""
UNIVERSAL_INSTRUCTIONS = "首次启动请按应用提示完成数据授权。应用已内置数据服务器地址。"
PLATFORM_INSTRUCTIONS = {
    "mac": "完整解压 ZIP，再双击 AI-Ocean.app。支持 macOS 13.5 及以上的 Apple Silicon 和 Intel。\n"
           "应用使用本地临时签名。如果系统拦截，请向签发人核实包的来源。",
    "windows": "使用 Windows x64。完整解压 ZIP，在解压目录双击 AI-Ocean.exe，并保留全部文件。\n"
               "如果系统显示发布者未知，请向签发人核实包的来源。",
}


class PackageError(Exception):
    pass


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("重复的 JSON 字段")
    return result


def read_invite(stream):
    if stream.isatty():
        raise PackageError("请通过非终端标准输入传入一条签发邀请 JSON")
    raw = stream.read(INVITE_LIMIT + 1)
    if len(raw) > INVITE_LIMIT:
        raise PackageError("邀请 JSON 超出长度限制")
    line = raw
    if line.endswith(b"\r\n"):
        line = line[:-2]
    elif line.endswith(b"\n"):
        line = line[:-1]
    try:
        if b"\n" in line or b"\r" in line:
            raise ValueError("邀请 JSON 含多行")
        invite = json.loads(line.decode("utf-8"), object_pairs_hook=unique_keys)
    except (ValueError, RecursionError):
        raise PackageError("邀请须为一条有效的 UTF-8 JSON") from None

    if (not isinstance(invite, dict) or invite.keys() != {"id", "token", "expiresAt"}
            or not isinstance(invite["id"], str) or not GRANT_ID.fullmatch(invite["id"])
            or not isinstance(invite["token"], str) or not INVITE_TOKEN.fullmatch(invite["token"])
            or type(invite["expiresAt"]) is not int
            or not time.time_ns() // 1_000_000 < invite["expiresAt"] <= (1 << 53) - 1):
        raise PackageError("邀请字段无效或已过期")
    return (json.dumps(invite, separators=(",", ":")) + "\n").encode("ascii")


@contextmanager
def open_directory(path, label):
    if not path.is_absolute() or ".." in path.parts:
        raise PackageError(f"{label}须使用无上级跳转的路径")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(path.anchor, flags)
    try:
        for component in path.parts[1:]:
            try:
                child = os.open(component, flags, dir_fd=directory)
            except OSError:
                raise PackageError(f"{label}目录缺失、不可读或含符号链接") from None
            os.close(directory)
            directory = child
        yield directory
    finally:
        os.close(directory)


@contextmanager
def open_member(directory, filename, name):
    try:
        expected = os.stat(filename, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISREG(expected.st_mode):
            raise PackageError(f"打包输入须为普通文件 {name}")
        source_fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except OSError:
        raise PackageError(f"打包输入缺失或不可读 {name}") from None
    with os.fdopen(source_fd, "rb") as source:
        actual = os.fstat(source.fileno())
        if not stat.S_ISREG(actual.st_mode) or not os.path.samestat(expected, actual):
            raise PackageError(f"打包输入类型改变 {name}")
        yield source, actual


def write_file(root, name, content, mode=0o600):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with target.open("xb") as file:
        file.write(content)
    target.chmod(mode)


def copy_member(root, directory, filename, name, mode=0o600, preserve_execute=False):
    with open_member(directory, filename, name) as (source, actual):
        if preserve_execute and actual.st_mode & stat.S_IXUSR:
            mode = 0o700
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with target.open("xb") as file:
            shutil.copyfileobj(source, file)
        target.chmod(mode)


def validated_names(names, label):
    seen = set()
    for name in names:
        key = normalize("NFC", name).casefold()
        stem = name.split(".", 1)[0].rstrip(" ")
        if WINDOWS_INVALID.search(name) or name.endswith((" ", ".")) or WINDOWS_DEVICE.fullmatch(stem) or key in seen:
            raise PackageError(f"{label}含不适用于跨平台 ZIP 的文件名")
        seen.add(key)
        yield name


def copy_modules(root, path, required=(), suffixes=(".mjs",), prefix=""):
    with open_directory(ROOT / path, path) as directory:
        names = sorted(name for name in os.listdir(directory)
                       if name.startswith(prefix) and name.endswith(suffixes)
                       and not name.startswith((".", "test-", "test_", "bench-"))
                       and ".test." not in name and ".spec." not in name)
        if path == "src/simple":
            names = [name for name in names if name != "collector-server.mjs" and not name.startswith("shared-center-")]
        missing = set(required).difference(names)
        if missing:
            raise PackageError(f"{path} 缺少必需的客户端模块 {'、'.join(sorted(missing))}")
        for name in validated_names(names, path):
            copy_member(root, directory, name, f"{path}/{name}")


@contextmanager
def open_child_directory(parent, child, label):
    try:
        directory = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except OSError:
        raise PackageError(f"{label}目录缺失、不可读或含符号链接") from None
    try:
        yield directory
    finally:
        os.close(directory)


def copy_playwright_tree(root, directory, prefix):
    names = sorted(name for name in os.listdir(directory)
                   if not name.startswith(".") and name not in {"node_modules", "__pycache__", "test", "tests", "fixtures"})
    for name in validated_names(names, "Playwright Core"):
        destination = f"{prefix}/{name}"
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            with open_child_directory(directory, name, "Playwright Core") as child:
                copy_playwright_tree(root, child, destination)
        else:
            copy_member(root, directory, name, destination, preserve_execute=True)


def copy_playwright(root, path):
    with open_directory(path, "Playwright Core") as directory:
        manifest_name = f"{PLAYWRIGHT_ROOT}/package.json"
        with open_member(directory, "package.json", manifest_name) as (source, _):
            manifest = source.read(65_537)
        try:
            if len(manifest) > 65_536:
                raise ValueError("manifest too large")
            package = json.loads(manifest.decode("utf-8"), object_pairs_hook=unique_keys)
            if not isinstance(package, dict) or package.get("name") != "playwright-core":
                raise ValueError("wrong npm package")
        except (ValueError, RecursionError):
            raise PackageError("Playwright Core 的 package.json 无效") from None
        write_file(root, manifest_name, manifest)
        for name in PLAYWRIGHT_FILES:
            copy_member(root, directory, name, f"{PLAYWRIGHT_ROOT}/{name}", preserve_execute=True)
        for name in PLAYWRIGHT_DIRECTORIES:
            with open_child_directory(directory, name, "Playwright Core") as child:
                copy_playwright_tree(root, child, f"{PLAYWRIGHT_ROOT}/{name}")


def copy_source(root, name):
    path = Path(name)
    with open_directory(ROOT / path.parent, name) as directory:
        copy_member(root, directory, path.name, name)


def stage_payload(root, runtime_dir, playwright_dir, platform):
    for path, required in SOURCE_MODULES.items():
        suffixes = (".mjs", ".js") if path == "src/standalone" else (".mjs",)
        copy_modules(root, path, required, suffixes=suffixes)
    for path in SUPPORT_SCRIPTS:
        copy_modules(root, path, suffixes=(".mjs", ".py"))
    copy_modules(root, "scripts", {"dashboard-launch-check.mjs"}, prefix="dashboard-")
    copy_modules(root, "src/simple/web", {"app.js", "index.html", "style.css"}, suffixes=(".js", ".mjs", ".html", ".css"))
    copy_modules(root, "src/dashboard/web", suffixes=(".js", ".mjs", ".html", ".css"))
    copy_modules(root, "src/dashboard/web/media", suffixes=(".jpg", ".mp4"))
    for path in HELP_DIRS:
        copy_source(root, f"{path}/SKILL.md")
        if (ROOT / path / "references").is_dir():
            copy_modules(root, f"{path}/references", suffixes=(".md",))
    for name in (*SOURCE_FILES, *(f"deploy/ubuntu-center/browser/{file}" for file in BROWSER_FILES)):
        copy_source(root, name)
    copy_playwright(root, playwright_dir)
    for target in PLATFORM_RUNTIMES[platform]:
        runtime = runtime_dir / target
        exe = Path(RUNTIMES[target])
        with open_directory(runtime / exe.parent, f"{target} 运行时") as directory:
            copy_member(root, directory, exe.name, f"runtime/{target}/{exe}", 0o700)
        with open_directory(runtime, f"{target} 许可证") as directory:
            copy_member(root, directory, "LICENSE", f"runtime/{target}/LICENSE")


def build_command(message, *command, env=None, cwd=None):
    try:
        subprocess.run(command, check=True, capture_output=True, stdin=subprocess.DEVNULL, env=env, cwd=cwd)
    except subprocess.CalledProcessError as error:
        details = error.stderr.decode("utf-8", "replace").strip()
        raise PackageError(f"{message}（退出码 {error.returncode}）\n{details}") from None
    except OSError:
        raise PackageError(f"{message}，请检查本机构建工具") from None


def prepare_mac(stage, app):
    contents = app / "Contents"
    launcher = contents / "MacOS/AI-Ocean"
    launcher.parent.mkdir(parents=True, mode=0o700)
    build_command("macOS 启动器编译失败", "/usr/bin/xcrun", "clang", "-arch", "arm64", "-arch", "x86_64",
                  "-mmacosx-version-min=13.5", "-fobjc-arc", "-O2", "-Wall", "-Werror",
                  "-framework", "Cocoa", str(LAUNCHER / "macos.m"), "-o", str(launcher))
    launcher.chmod(0o755)
    metadata = {
        "CFBundleDevelopmentRegion": "zh-Hans",
        "CFBundleDisplayName": "AI-Ocean",
        "CFBundleExecutable": "AI-Ocean",
        "CFBundleIdentifier": "org.ai-ocean.personal",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": "AI-Ocean",
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": "1.01",
        "CFBundleVersion": "1.01",
        "LSMinimumSystemVersion": "13.5",
        "NSHighResolutionCapable": True,
    }
    write_file(stage, "AI-Ocean.app/Contents/Info.plist", plistlib.dumps(metadata))


def prepare_windows(root, go):
    env = {**os.environ, "GOOS": "windows", "GOARCH": "amd64", "GOAMD64": "v1", "CGO_ENABLED": "0", "GOTOOLCHAIN": "local",
           "GO111MODULE": "off", "GOENV": "off", "GOFLAGS": "", "GOWORK": "off", "GOPROXY": "off", "GOSUMDB": "off"}
    env.pop("GOROOT", None)
    env.pop("GOEXPERIMENT", None)
    build_command("Windows 启动器编译失败", str(go), "build", "-trimpath", "-buildvcs=false",
                  "-ldflags=-s -w -buildid=", "-o", str(root / "AI-Ocean.exe"),
                  str(LAUNCHER / "windows.go"), env=env, cwd=LAUNCHER)
    (root / "AI-Ocean.exe").chmod(0o700)
    goroot = Path(go).resolve().parent.parent
    with open_directory(goroot, "Go 许可证") as directory:
        for filename in ("LICENSE", "PATENTS"):
            copy_member(root, directory, filename, f"runtime/Go-{filename}.txt")


def write_archive(stream, runtime_dir, playwright_dir, invite, platform, go):
    with tempfile.TemporaryDirectory(prefix="ai-ocean-build-") as build:
        stage = Path(build).resolve()
        app = stage / "AI-Ocean.app"
        root = app / "Contents/Resources" if platform == "mac" else stage
        if platform == "mac":
            prepare_mac(stage, app)
        else:
            prepare_windows(root, go)
        stage_payload(root, runtime_dir, playwright_dir, platform)
        if invite is None:
            write_file(root, "universal.json", UNIVERSAL_MARKER)
            authorization = UNIVERSAL_INSTRUCTIONS
        else:
            write_file(root, "personal-invite.json", invite)
            authorization = PERSONAL_INSTRUCTIONS
        if platform == "mac":
            build_command("macOS 应用签名失败", "/usr/bin/codesign", "--force", "--sign", "-",
                          "--timestamp=none", str(app))
            build_command("macOS 应用签名核验失败", "/usr/bin/codesign", "--verify", "--deep", "--strict", str(app))
            (app / "Contents/_CodeSignature/CodeResources").chmod(0o600)
        readme = README.format(launch=PLATFORM_INSTRUCTIONS[platform], authorization=authorization)
        write_file(stage, "使用说明.txt", readme.encode("utf-8"))
        with ZipFile(stream, "w") as archive:
            for path in sorted(stage.rglob("*")):
                if path.is_file():
                    entry = ZipInfo(path.relative_to(stage).as_posix())
                    status = path.stat()
                    entry.create_system = 3
                    entry.external_attr = status.st_mode << 16
                    entry.file_size = status.st_size
                    entry.compress_type = ZIP_DEFLATED
                    with path.open("rb") as source, archive.open(entry, "w") as target:
                        shutil.copyfileobj(source, target)


def package(output, runtime_dir, playwright_dir, invite_stream, platform, go):
    if output.suffix.lower() != ".zip":
        raise PackageError("请为输出指定新的绝对 ZIP 路径")
    with open_directory(output.parent, "输出") as directory:
        status = os.fstat(directory)
        if status.st_uid != os.geteuid() or status.st_mode & 0o022:
            raise PackageError("输出目录须归当前用户所有，且仅当前用户可写")
        try:
            os.stat(output.name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise PackageError("输出路径已存在，请选择新的 ZIP 文件")

        invite = read_invite(invite_stream) if invite_stream is not None else None
        temporary = ".ai-ocean-public-personal-" + secrets.token_hex(16)
        flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        staged = os.open(temporary, flags, 0o600, dir_fd=directory)
        published = False
        try:
            with os.fdopen(staged, "w+b") as stream:
                os.fchmod(stream.fileno(), 0o600)
                write_archive(stream, runtime_dir, playwright_dir, invite, platform, go)
                stream.flush()
                os.fsync(stream.fileno())
            # Publish only the completed archive. A racing file or symlink wins the name.
            try:
                os.link(temporary, output.name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                raise PackageError("输出路径已存在，请选择新的 ZIP 文件") from None
            published = True
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass
            except (OSError, KeyboardInterrupt):
                if published:
                    raise PackageError("ZIP 已生成，打包临时文件仍需清理") from None
                raise


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--runtime-dir", required=True, type=Path, help="已核验的 Node.js 运行时目录")
    parser.add_argument("--playwright-core", required=True, type=Path, help="已核验的 npm playwright-core 包目录")
    parser.add_argument("--platform", required=True, choices=PLATFORM_RUNTIMES, help="接收设备的平台")
    parser.add_argument("--universal", action="store_true", help="生成通用包，首次启动时授权")
    parser.add_argument("--go", type=Path, help="本机已安装的 Go 可执行文件，仅用于 Windows 构建")
    parser.add_argument("--out", required=True, type=Path, help="新的绝对 ZIP 路径")
    options = parser.parse_args()
    try:
        if os.name != "posix":
            raise PackageError("打包命令请在 macOS 或 Linux 上运行")
        if options.platform == "mac" and sys.platform != "darwin":
            raise PackageError("macOS 包需要在装有 Xcode 命令行工具的 Mac 上构建")
        go = options.go
        if options.platform == "windows":
            go = go or (BUNDLED_GO if BUNDLED_GO.is_file() else shutil.which("go"))
            if not go:
                raise PackageError("Windows 包需要本地 Go 工具链，请用 --go 指定")
            go = Path(go).resolve()
        invite_stream = None if options.universal else sys.stdin.buffer
        package(options.out, options.runtime_dir.absolute(), options.playwright_core.absolute(), invite_stream,
                options.platform, go)
    except PackageError as error:
        parser.exit(1, f"{error}\n")
    except (OSError, KeyboardInterrupt):
        parser.exit(1, "ZIP 生成失败，请核对输入、输出目录和可用磁盘空间\n")


if __name__ == "__main__":
    main()
