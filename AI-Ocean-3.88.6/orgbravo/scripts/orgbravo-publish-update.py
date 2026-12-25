import fcntl
import grp
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


def prepare_directory(path, mode):
    path.mkdir(mode=mode, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError("发布目录类型、所有者或权限异常")
    path.chmod(mode)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_manifest(raw):
    data = json.loads(raw)
    if (not re.fullmatch(r"2\.[12345678]\.(0|[1-9][0-9]{0,3})", data["build"]) or
            data["target"] != "orgbravo-" + data["build"][:3] + "-macOS-arm64" or
            type(data["size"]) is not int or
            not 0 < data["size"] <= 96 * 1024 * 1024):
        raise ValueError("清单目标、版本或大小无效")
    return data


def receive(file, stream, count, digest, mode):
    remaining = count
    with file.open("xb") as output:
        while remaining:
            chunk = stream.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise ValueError("上传中断")
            output.write(chunk)
            remaining -= len(chunk)
        output.flush()
        os.fchmod(output.fileno(), mode)
        os.fsync(output.fileno())
    check_file(file, count, digest, mode)


def check_file(file, count, expected, mode):
    info = file.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != mode or info.st_size != count):
        raise ValueError(file.name + " 文件类型、大小或权限异常")
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(file.name + " 摘要不一致")


def commit(public, private, staged, manifest):
    suffix = "" if manifest["build"].startswith("2.1.") else "-" + manifest["build"][:3]
    latest = public / ("latest" + suffix + ".json")
    pending = staged / "latest.json"
    archive = public / ("Orgbravo-" + manifest["build"] + "-macOS-arm64.zip")
    present = archive.exists()
    if present:
        check_file(archive, manifest["size"], manifest["zipSha256"], 0o644)
    if latest.exists():
        previous = latest.read_bytes()
        current = read_manifest(previous)
        if current["target"] != manifest["target"]:
            raise ValueError("现有清单与发布渠道不一致")
        if previous == pending.read_bytes():
            if not present:
                raise ValueError("当前版本的安装包缺失")
            return "已发布 " + manifest["build"]
        if int(current["build"].split(".")[-1]) >= int(manifest["build"].split(".")[-1]):
            raise ValueError("新版本必须高于当前版本 " + current["build"])
        backup = staged / ("previous" + suffix + ".json")
        receive(backup, io.BytesIO(previous), len(previous), hashlib.sha256(previous).hexdigest(), 0o600)
        backup.replace(private / backup.name)
        sync_directory(private)
    if not present:
        (staged / archive.name).replace(archive)
        sync_directory(public)
    pending.replace(latest)
    sync_directory(public)
    return "发布成功 " + manifest["build"]


def publish(base, stream, length, digest):
    if not 0 < length <= 16 * 1024:
        raise ValueError("清单大小无效")
    private = base / ".private"
    public = base / "orgbravo" / "mac"
    prepare_directory(base, 0o750)
    prepare_directory(private, 0o700)
    prepare_directory(public.parent, 0o755)
    prepare_directory(public, 0o755)
    with tempfile.TemporaryDirectory(dir=private) as folder:
        staged = Path(folder)
        pending = staged / "latest.json"
        receive(pending, stream, length, digest, 0o644)
        manifest = read_manifest(pending.read_bytes())
        archive = staged / ("Orgbravo-" + manifest["build"] + "-macOS-arm64.zip")
        receive(archive, stream, manifest["size"], manifest["zipSha256"], 0o644)
        if stream.read(1):
            raise ValueError("上传内容超过清单大小")
        with (private / "publish.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return commit(public, private, staged, manifest)


if __name__ == "__main__":
    if os.geteuid() != 0:
        sys.exit("需要 root 权限发布更新")
    os.umask(0o077)
    try:
        base = Path("/var/lib/orgbravo-mac-updates")
        prepare_directory(base, 0o750)
        os.chown(base, -1, grp.getgrnam("nginx").gr_gid, follow_symlinks=False)
        print(publish(base, sys.stdin.buffer, int(sys.argv[1]), sys.argv[2]))
    except (OSError, ValueError, TypeError, KeyError) as error:
        sys.exit("发布失败，" + str(error))
