"""签发、列出或撤销 AI-Ocean 1.01 独立客户端的设备邀请。"""

import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import time
from unicodedata import normalize


PACKAGER = Path(__file__).with_name("package-personal.py").resolve()
SSH = "/usr/bin/ssh"
ACCESS = (
    "/usr/bin/sudo", "-n", "-u", "ai-ocean-collector", "--",
    "/opt/ai-ocean-center/node/bin/node", "/opt/ai-ocean-data/current/deploy/standalone-data/operator-access.mjs",
)
HOST = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*")
IDENTIFIER = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
TOKEN = re.compile(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")
INVALID_LABEL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028-\u202e\u2066-\u2069]")
LIST_TIMES = ("issuedAt", "expiresAt", "redeemedAt", "sessionExpiresAt", "revokedAt")
PERMANENT_EXPIRES_AT = (1 << 53) - 1


class IssueError(Exception):
    """An error whose message is safe to show in the operator terminal."""


def is_id(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None


def is_date(value):
    return type(value) is int and 0 < value <= PERMANENT_EXPIRES_AT


def decode_json(data):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError()
        return result

    try:
        return json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise IssueError("数据服务返回的管理回执无效") from None


class Access:
    def __init__(self, options, run=subprocess.run):
        self.run = run
        self.host = options.host
        if not HOST.fullmatch(self.host) or not 1 <= options.port <= 65535:
            raise IssueError("请指定有效的 SSH 用户、主机和端口")
        key, known = (self.ssh_path(value) for value in (options.key, options.known_hosts))
        pinned = str(known).replace('\\', '\\\\').replace('"', '\\"')
        self.ssh = [SSH, "-F", "/dev/null", "-T", "-a", "-x", "-p", str(options.port), "-i", str(key),
                    "-o", f'UserKnownHostsFile="{pinned}"', "-o", "GlobalKnownHostsFile=/dev/null",
                    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "BatchMode=yes",
                    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "ClearAllForwardings=yes",
                    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2"]

    @staticmethod
    def ssh_path(path):
        path = path.expanduser().absolute()
        if INVALID_LABEL.search(str(path)) or any(char in str(path) for char in "%$") or not path.is_file():
            raise IssueError("请指定有效的 SSH 身份文件和已核验的 known_hosts 文件")
        return path

    def call(self, operation, *arguments):
        command = shlex.join((*ACCESS, operation, *arguments))
        if operation == "issue":
            # operator-access permits sending the invitation only to a pipe.
            command = shlex.join(("/bin/bash", "-o", "pipefail", "-c", command + " | /usr/bin/cat"))
        try:
            result = self.run([*self.ssh, "--", self.host, command], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise IssueError(f"数据服务的 {operation} 操作未取得回执，请核对 SSH 主机公钥及权限") from None
        if result.returncode:
            raise IssueError(f"数据服务的 {operation} 操作未成功，请核对 SSH 主机公钥及权限")
        return result.stdout

    def issue(self, label, *, permanent=False):
        arguments = [f"--label={label}"]
        if permanent:
            arguments.append("--permanent")
        data = self.call("issue", *arguments)
        if len(data) > 4096:
            raise IssueError("设备邀请回执无效")
        value = decode_json(data)
        if (not isinstance(value, dict) or value.keys() != {"id", "token", "expiresAt"}
                or not is_id(value["id"]) or not isinstance(value["token"], str) or not TOKEN.fullmatch(value["token"])
                or not is_date(value["expiresAt"]) or value["expiresAt"] <= time.time_ns() // 1_000_000):
            raise IssueError("设备邀请回执无效或已过期")
        return value

    def list(self):
        value = decode_json(self.call("list"))
        if not isinstance(value, list):
            raise IssueError("设备名单回执无效")
        rows = []
        for row in value:
            if (not isinstance(row, dict) or not is_id(row.get("id")) or not isinstance(row.get("label"), str)
                    or INVALID_LABEL.search(row["label"]) or not {"id", "label", *LIST_TIMES}.issubset(row)
                    or any(row[key] is not None and not is_date(row[key]) for key in LIST_TIMES)
                    or row["issuedAt"] is None or row["expiresAt"] is None):
                raise IssueError("设备名单回执无效")
            rows.append({key: row[key] for key in ("id", "label", *LIST_TIMES)})
        return rows

    def revoke(self, identifier):
        if not is_id(identifier):
            raise IssueError("请指定有效的设备邀请 ID")
        if self.call("revoke", f"--id={identifier}").strip() != f"已撤销 {identifier}".encode():
            raise IssueError("撤销回执无效，请按 ID 核对设备名单")


def pair_names(options):
    packages = {"mac": options.mac_out, "windows": options.windows_out}
    for name in packages.values():
        if (Path(name).name != name or not name.lower().endswith(".zip") or name.startswith(".")
                or "\\" in name or INVALID_LABEL.search(name)):
            raise IssueError("请为每个平台指定新的 ZIP 文件名")
    if len({normalize("NFC", name).casefold() for name in packages.values()}) != len(packages):
        raise IssueError("macOS 和 Windows 必须使用不同的 ZIP 文件名")
    return packages


def build_package(platform, output, options, invitation, run=subprocess.run):
    command = [sys.executable, "-ISB", str(PACKAGER), "--runtime-dir", str(options.runtime_dir),
               "--playwright-core", str(options.playwright_core), "--platform", platform, "--out", str(output)]
    if options.go and platform == "windows":
        command.extend(("--go", str(options.go)))
    try:
        result = run(command, input=json.dumps(invitation).encode("ascii") + b"\n", stdout=subprocess.PIPE,
                     stderr=subprocess.PIPE, timeout=300, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise IssueError(f"{platform} 包构建未完成，请检查本机运行时、构建工具和磁盘空间") from None
    if result.returncode:
        raise IssueError(f"{platform} 包构建失败，请检查本机运行时、构建工具和磁盘空间")


def revoke_failed(access, label, identifier):
    try:
        if not identifier:
            found = [row for row in access.list() if row["label"] == label]
            if len(found) != 1:
                raise IssueError("签发状态待核")
            identifier = found[0]["id"]
            if found[0]["revokedAt"] is not None:
                return f"已核实撤销 {identifier}"
        try:
            access.revoke(identifier)
        except IssueError:
            if not any(row["id"] == identifier and row["revokedAt"] is not None for row in access.list()):
                raise
        return f"已核实撤销 {identifier}"
    except IssueError:
        return f"撤销未确认，请用 list 核对 {identifier or label}，必要时按 ID 撤销"


def issue_pair(options, access, build=build_package):
    packages = pair_names(options)
    if not 1 <= len(options.label.strip()) <= 53 or INVALID_LABEL.search(options.label):
        raise IssueError("收件人标签须为 1 至 53 个字符，且不能含控制字符")
    label = f"{options.label.strip()} [{secrets.token_hex(12)}]"
    if sys.platform != "darwin":
        raise IssueError("成对签发需在可构建 macOS 包的 Mac 上运行")
    output = options.out_dir.expanduser().resolve(strict=True)
    directory = os.open(output, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise IssueError("输出目录须归当前用户所有，且仅当前用户可写")
        for name in packages.values():
            try:
                os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise IssueError("输出路径已存在，请选择新的 ZIP 文件")
        identifier = None
        attempted = False
        staged = {}
        try:
            with tempfile.TemporaryDirectory(prefix=".ai-ocean-issue-", dir=output) as temporary:
                attempted = True
                invitation = access.issue(label)
                identifier = invitation["id"]
                for platform, name in packages.items():
                    build(platform, Path(temporary) / name, options, invitation)
                for name in packages.values():
                    source = Path(temporary) / name
                    info = source.lstat()
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                        raise IssueError("构建结果须为当前用户独占的 ZIP 文件")
                    staged[name] = info
                    os.link(source, name, dst_dir_fd=directory, follow_symlinks=False)
        except (Exception, KeyboardInterrupt) as error:
            warnings = [revoke_failed(access, label, identifier)] if attempted else []
            for name, info in staged.items():
                try:
                    final = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if os.path.samestat(info, final):
                        os.unlink(name, dir_fd=directory)
                except FileNotFoundError:
                    pass
                except OSError:
                    warnings.append(f"请清理本次输出文件 {name}")
            message = str(error) if isinstance(error, IssueError) else "成对签发中断或输出路径被占用"
            raise IssueError("\n".join([message, *warnings])) from None
        return {"id": identifier, "label": label, "files": {platform: str(output / name) for platform, name in packages.items()}}
    finally:
        os.close(directory)


def main():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--host", required=True, help="Ubuntu SSH 地址，格式为 用户@主机")
    common.add_argument("--port", type=int, default=22, help="SSH 端口")
    common.add_argument("--known-hosts", required=True, type=Path, help="已核验的 OpenSSH 主机公钥文件")
    common.add_argument("--key", required=True, type=Path, help="现有的管理员 SSH 身份文件路径")
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="operation", required=True)
    issue = commands.add_parser("issue", parents=[common], allow_abbrev=False, help="签发 macOS 与 Windows 两个新包")
    issue.add_argument("--label", required=True, help="收件人标签，用于同一邀请的两个平台包")
    issue.add_argument("--out-dir", required=True, type=Path, help="已存在的管理员输出目录")
    issue.add_argument("--mac-out", required=True, help="macOS ZIP 文件名")
    issue.add_argument("--windows-out", required=True, help="Windows ZIP 文件名")
    issue.add_argument("--runtime-dir", required=True, type=Path, help="已核验的 Node.js 运行时目录")
    issue.add_argument("--playwright-core", required=True, type=Path, help="已核验的 Playwright Core 目录")
    issue.add_argument("--go", type=Path, help="本机 Windows 构建所需的 Go 可执行文件")
    commands.add_parser("list", parents=[common], allow_abbrev=False, help="列出独立数据服务邀请及会话元数据")
    revoke = commands.add_parser("revoke", parents=[common], allow_abbrev=False, help="撤销一笔邀请或其兑换会话")
    revoke.add_argument("--id", required=True, help="签发记录的 ID")
    options = parser.parse_args()

    def interrupted(_signal, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, interrupted)
    try:
        access = Access(options)
        if options.operation == "issue":
            print(json.dumps(issue_pair(options, access), ensure_ascii=False))
        elif options.operation == "list":
            print(json.dumps(access.list(), ensure_ascii=False))
        else:
            access.revoke(options.id)
            print(f"已撤销 {options.id}")
    except IssueError as error:
        parser.exit(1, f"{error}\n")
    except (OSError, KeyboardInterrupt):
        parser.exit(1, "操作中断或本机文件不可用，请核对输出目录和签发名单\n")


if __name__ == "__main__":
    main()
