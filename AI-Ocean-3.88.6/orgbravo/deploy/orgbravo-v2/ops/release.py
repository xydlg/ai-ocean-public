import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


def require(check, reason):
    if not check:
        raise ValueError(reason)


def checksum(path):
    digest = hashlib.sha256()
    require(path.is_dir() and not path.is_symlink(), "缺少已发布目录")
    manifest = []
    for entry in path.rglob("*"):
        item = entry.lstat()
        require(not entry.is_symlink() and item.st_uid == 0 and not item.st_mode & 0o022, "发布目录权限不符")
        if entry.is_dir():
            continue
        require(entry.is_file() and item.st_nlink == 1 and 0 < item.st_size <= 2 * 1024**2, "发布文件无效")
        manifest.append((entry.relative_to(path).as_posix(), hashlib.sha256(entry.read_bytes()).hexdigest()))
    for name, sha in sorted(manifest):
        digest.update(f"{name}\0{sha}\n".encode())
    require((path / "src/orgbravo/server.mjs").is_file(), "中心入口缺失")
    return digest.hexdigest(), len(manifest)


def sync(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def unpack(target, expected, runtime):
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".stage-") as work:
        stage = Path(work) / "Center"
        stage.mkdir(mode=0o755)
        size = 0
        with tarfile.open(mode="r|gz", fileobj=sys.stdin.buffer) as archive:
            for index, entry in enumerate(archive):
                parts = PurePosixPath(entry.name).parts
                require(index < 1024 and parts and parts[0] == "Center" and ".." not in parts and
                        re.fullmatch(r"[A-Za-z0-9_./@-]+", entry.name), "发布包路径无效")
                if entry.isdir():
                    continue
                size += entry.size
                require(entry.isfile() and 0 < entry.size <= 2 * 1024**2 and size <= 32 * 1024**2, "发布包类型或大小无效")
                dest = Path(work).joinpath(*parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as output:
                    shutil.copyfileobj(archive.extractfile(entry), output)
                    output.flush()
                    os.fsync(output.fileno())
        require(checksum(stage)[0] == expected, "与打包摘要不符")
        for directory, subdirs, files in os.walk(stage, topdown=False):
            for file in files:
                path = Path(directory) / file
                if path.suffix in (".js", ".mjs"):
                    subprocess.run([runtime, "--check", path], timeout=10, check=True)
                path.chmod(0o644)
            Path(directory).chmod(0o755)
            sync(directory)
        if not target.exists():
            stage.rename(target)
            sync(target.parent)


def switch(root, target, previous):
    current = root / "current"
    require(previous == "none" and not os.path.lexists(current) or
            re.fullmatch(r"[a-f0-9]{64}", previous) and current.is_symlink() and
            current.resolve(strict=True) == root / "releases" / previous, "现役版本已变化，停止切换")
    state = subprocess.check_output(["systemctl", "show", root.name + ".service",
                                     "-p", "ActiveState", "--value"], text=True, timeout=10)
    require(state.strip() == "inactive", "必须先平稳停止中心")
    temporary = root / (".switch-" + str(os.getpid()))
    temporary.symlink_to(target.relative_to(root))
    try:
        os.replace(temporary, current)
        sync(root)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("stage", "verify", "switch"))
    parser.add_argument("--digest", required=True)
    parser.add_argument("--previous")
    parser.add_argument("--root", default="/opt/ai-ocean-orgbravo-v2", type=Path)
    args = parser.parse_args()
    root = args.root
    require(os.geteuid() == 0 and root in (Path("/opt/ai-ocean-orgbravo-v2"), Path("/opt/ai-ocean-orgbravo-v2-test"))
            and re.fullmatch(r"[a-f0-9]{64}", args.digest),
            "仅支持管理员和完整的发布摘要")
    for path in (root, root / "releases"):
        require(path.resolve(strict=True) == path and path.is_dir() and path.stat().st_uid == 0
                and not path.stat().st_mode & 0o022, "发布根目录权限无效")
    require((args.action == "switch") == (args.previous is not None), "切换时必须指定旧版本或 none")
    os.umask(0o022)
    target = root / "releases" / args.digest
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not target.is_symlink(), "版本目录不能是符号链接")
        if args.action == "stage":
            unpack(target, args.digest, root / "runtime/v24.24.0/bin/node")
        digest, count = checksum(target)
        require(digest == args.digest, "已安装内容与指定摘要不符")
        if args.action == "switch":
            switch(root, target, args.previous)
        print(json.dumps({"action": args.action, "digest": digest, "files": count}))
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (OSError, tarfile.TarError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc) if type(exc) is ValueError else "发布未完成，请检查压缩包、路径、运行时或部署锁")
