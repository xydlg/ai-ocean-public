"""为通用 AI-Ocean 客户端签发单台设备的一次性激活码。"""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import runpy
import secrets
import signal
import sys


personal = runpy.run_path(str(Path(__file__).with_name("issue-personal.py")))
Access = personal["Access"]
IssueError = personal["IssueError"]
INVALID_LABEL = personal["INVALID_LABEL"]
PERMANENT_EXPIRES_AT = personal["PERMANENT_EXPIRES_AT"]


@contextmanager
def activation_destination(path):
    if os.name != "posix":
        raise IssueError("请在 macOS 或 Linux 的管理员终端签发激活码")
    path = path.expanduser()
    if path.suffix.lower() != ".txt" or INVALID_LABEL.search(path.name):
        raise IssueError("请指定一个新的 TXT 文件路径")
    destination = path.parent.resolve(strict=True) / path.name
    directory = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        status = os.fstat(directory)
        if status.st_uid != os.geteuid() or status.st_mode & 0o022:
            raise IssueError("输出目录须归当前用户所有，且仅当前用户可写")
        try:
            os.stat(destination.name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise IssueError("输出路径已存在，请选择新的 TXT 文件")
        yield directory, destination
    finally:
        os.close(directory)


def write_activation(directory, name, token):
    data = token.encode("ascii") + b"\n"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    descriptor = os.open(name, flags, 0o600, dir_fd=directory)
    original = None
    try:
        try:
            original = os.fstat(descriptor)
            os.fchmod(descriptor, 0o600)
            if os.write(descriptor, data) != len(data):
                raise OSError("激活码文件未写完整")
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except (OSError, KeyboardInterrupt):
        try:
            current = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if original is not None and os.path.samestat(original, current):
                os.unlink(name, dir_fd=directory)
        except FileNotFoundError:
            pass
        except OSError:
            raise IssueError("激活码文件写入失败，请清理本次输出文件") from None
        raise


def issue_activation(options, access, write=write_activation):
    clean_label = options.label.strip()
    if not 1 <= len(clean_label) <= 53 or INVALID_LABEL.search(options.label):
        raise IssueError("收件人标签须为 1 至 53 个字符，且不能含控制字符")
    label = f"{clean_label} [{secrets.token_hex(12)}]"
    with activation_destination(options.out) as (directory, destination):
        identifier = None
        try:
            invite = access.issue(label, permanent=options.permanent)
            identifier = invite["id"]
            if options.permanent and invite["expiresAt"] != PERMANENT_EXPIRES_AT:
                raise IssueError("设备邀请回执未确认永久有效")
            write(directory, destination.name, invite["token"])
        except (IssueError, OSError, KeyboardInterrupt) as error:
            recovery = personal["revoke_failed"](access, label, identifier)
            message = str(error) if isinstance(error, IssueError) else "激活码文件未写入，请核对输出路径"
            raise IssueError(f"{message}\n{recovery}") from None
    return {"id": identifier, "label": label, "file": str(destination)}


def main(access_factory=Access):
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--host", required=True, help="Ubuntu SSH 地址，格式为 用户@主机")
    common.add_argument("--port", type=int, default=22, help="SSH 端口")
    common.add_argument("--known-hosts", required=True, type=Path, help="已核验的 OpenSSH 主机公钥文件")
    common.add_argument("--key", required=True, type=Path, help="现有的管理员 SSH 身份文件路径")
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="operation", required=True)
    issue = commands.add_parser("issue", parents=[common], allow_abbrev=False, help="签发个人激活码")
    issue.add_argument("--label", required=True, help="收件人标签")
    issue.add_argument("--out", required=True, type=Path, help="当前用户私有目录中的新 TXT 路径")
    issue.add_argument("--permanent", action="store_true", help="签发永久有效的一次性激活码")
    options = parser.parse_args()

    def interrupted(_signal, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, interrupted)
    try:
        print(json.dumps(issue_activation(options, access_factory(options)), ensure_ascii=False))
    except IssueError as error:
        parser.exit(1, f"{error}\n")
    except (OSError, KeyboardInterrupt):
        parser.exit(1, "操作中断或本机文件不可用，请核对输出路径和签发名单\n")


if __name__ == "__main__":
    main()
