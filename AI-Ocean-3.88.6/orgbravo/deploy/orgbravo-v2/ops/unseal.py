#!/usr/bin/env python3
import argparse
import ctypes
import gzip
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
from contextlib import contextmanager
from pathlib import Path

MIB = 1024 ** 2
SHA = re.compile(r"[0-9a-f]{64}")
SNAPSHOT = re.compile(r"orgbravo-([1-9][0-9]{0,15})-([0-9a-f]{64})\.sqlite")
HASHES = {"releaseSha256", "snapshotSha256", "configSha256", "recipientSha256"}


class Invalid(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


class Options(argparse.ArgumentParser):
    def error(self, message):
        raise Invalid("invalid_arguments")


def options():
    parser = Options(description="离线核验企业乙中心 CMS 加密备份。默认只检查，不启动中心或改动线上数据。",
                     epilog="密文、私钥和证书须为本人独占的 0400 或 0600 普通文件。仅处理原格式、快照小于 8 GiB 的归档。"
                            "导出后仍须使用 orgbravo-restore.mjs 恢复并重新核对授权。",
                     add_help=False, allow_abbrev=False)
    group = parser.add_argument_group("参数")
    group.add_argument("-h", "--help", action="help", help="显示帮助")
    group.add_argument("--archive", type=Path, required=True, help="CMS 密文路径")
    group.add_argument("--sha256", type=str.lower, required=True, help="从可信独立渠道取得的密文 SHA-256")
    group.add_argument("--key", type=Path, required=True, help="本地无口令 PEM 接收私钥路径")
    group.add_argument("--cert", type=Path, required=True, help="加密时使用的原始接收证书路径")
    group.add_argument("--openssl", type=Path, default=Path("/usr/bin/openssl"), help="可信 OpenSSL 3 绝对路径")
    group.add_argument("--expect-release", type=str.lower, help="预期打包时的中心发布 SHA-256")
    group.add_argument("--expect-accounts", type=int, help="预期采集广告户数")
    group.add_argument("--out", type=Path, help="核验通过后在本人 0700 私有目录下发布的新目录，禁止覆盖")
    args = parser.parse_args()
    require(SHA.fullmatch(args.sha256) and (args.expect_release is None or SHA.fullmatch(args.expect_release))
            and (args.expect_accounts is None or args.expect_accounts >= 0), "invalid_arguments")
    return args


def trusted(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.geteuid()) and
            not info.st_mode & 0o022, "untrusted_program")
    return path


@contextmanager
def private(path, limit):
    path = path.absolute()
    require(path.resolve(strict=True) == path, "unsafe_path")
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid() and
            stat.S_IMODE(info.st_mode) in (0o400, 0o600) and 0 < info.st_size <= limit, "unsafe_input")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb", buffering=0) as handle:
        def unchanged():
            current = os.fstat(handle.fileno())
            require(os.path.samestat(info, current) and os.path.samestat(info, path.lstat()) and
                    info.st_ctime_ns == current.st_ctime_ns and info.st_size == current.st_size, "input_changed")
        unchanged()
        yield handle
        unchanged()


def digest(handle):
    result = hashlib.sha256()
    while block := handle.read(MIB):
        result.update(block)
    handle.seek(0)
    return result.hexdigest()


def check_envelope(source):
    # OpenSSL cms -stream 使用不定长 BER。跳过收件人集合，只接受 AuthEnvelopedData 和 AES-256-GCM。
    header = bytes.fromhex("3080 060b2a864886f70d0109100117 a080 3080 020100 31")
    require(source.read(len(header)) == header, "unsupported_cms")
    size = source.read(1)[0]
    if size >= 128:
        require(129 <= size <= 131, "unsupported_cms")
        size = int.from_bytes(source.read(size - 128), "big")
    require(0 < size <= 65536, "unsupported_cms")
    source.seek(size, os.SEEK_CUR)
    require(source.read(14) == bytes.fromhex("3080 06092a864886f70d010701 30") and
            source.read(1)[0] < 128 and source.read(11) == bytes.fromhex("060960864801650304012e"),
            "unsupported_cms")
    source.seek(0)


def decrypt(args, clear):
    with private(args.archive, 8256 * MIB) as encrypted, private(args.key, MIB) as key, private(args.cert, 65536) as cert:
        require(digest(encrypted) == args.sha256, "ciphertext_digest")
        check_envelope(encrypted)
        recipient = digest(cert)
        require(args.openssl.is_absolute(), "untrusted_program")
        executable = trusted(args.openssl.resolve(strict=True))
        env = {"LC_ALL": "C", "OPENSSL_CONF": os.devnull}
        if sys.platform == "darwin":
            env["DYLD_LIBRARY_PATH"] = str(executable.parent.parent / "lib")
        version = subprocess.run([executable, "version"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, timeout=10)
        require(not version.returncode and version.stdout.startswith(b"OpenSSL 3."), "openssl_3_required")
        command = [executable, "cms", "-decrypt", "-binary", "-inform", "DER",
                   "-recip", f"/dev/fd/{cert.fileno()}", "-inkey", f"/dev/fd/{key.fileno()}", "-passin", "pass:"]
        result = subprocess.run(command, env=env, stdin=encrypted, stdout=clear, stderr=subprocess.DEVNULL,
                                pass_fds=(cert.fileno(), key.fileno()), timeout=1800)
        require(result.returncode == 0, "authentication_failed")
    clear.seek(0)
    return recipient


def member(stream, path, limit):
    info = tarfile.TarInfo.frombuf(stream.read(512), "ascii", "strict")
    require(info.type == tarfile.REGTYPE and info.name == path.name and not info.linkname and
            info.mode == 0o600 and 0 < info.size <= limit, "invalid_tar_member")
    remaining = info.size
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as target:
        while remaining:
            chunk = stream.read(min(remaining, MIB))
            require(chunk, "truncated_archive")
            target.write(chunk)
            remaining -= len(chunk)
        target.flush()
        os.fsync(target.fileno())
    padding = -info.size % 512
    require(stream.read(padding) == bytes(padding), "invalid_tar_padding")


def unique(pairs):
    values = dict(pairs)
    require(len(values) == len(pairs), "duplicate_field")
    return values


def unpack(clear, directory, recipient, expected):
    manifest = directory / "manifest.json"
    config = directory / "config.json"
    with gzip.GzipFile(fileobj=clear, mode="rb") as stream:
        member(stream, manifest, 4096)
        meta = json.loads(manifest.read_bytes(), object_pairs_hook=unique)
        require(isinstance(meta, dict) and meta.keys() == HASHES | {"snapshot", "createdAt"} and
                all(isinstance(meta[k], str) and SHA.fullmatch(meta[k]) for k in HASHES), "invalid_manifest")
        name = SNAPSHOT.fullmatch(meta["snapshot"])
        require(name and name[2] == meta["snapshotSha256"] and type(meta["createdAt"]) is int and
                int(name[1]) <= meta["createdAt"] <= 8_640_000_000_000_000, "invalid_manifest")
        require(recipient == meta["recipientSha256"], "recipient_mismatch")
        require(expected is None or expected == meta["releaseSha256"], "release_mismatch")
        snapshot = directory / name[0]
        member(stream, config, 512 * 1024)
        member(stream, snapshot, 8192 * MIB - 1)
        end = 1024 + (-(stream.tell() + 1024) % tarfile.RECORDSIZE)
        require(stream.read(end + 1) == bytes(end), "invalid_tar_end")
    settings = json.loads(config.read_bytes(), object_pairs_hook=unique)
    require(settings.get("directory") == "/var/lib/ai-ocean-orgbravo-v2" and "orderToken" not in settings,
            "invalid_config")
    return meta, snapshot, config


def verify(directory, clear, recipient, args):
    meta, snapshot, config = unpack(clear, directory, recipient, args.expect_release)
    verifier = trusted(Path(__file__).resolve().with_name("verify-state.py"))
    command = [sys.executable, "-I", "-B", verifier, "--snapshot", snapshot, "--config", config]
    if args.expect_accounts is not None:
        command += ["--expect-accounts", str(args.expect_accounts)]
    result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1800)
    report = json.loads(result.stdout)
    require(not result.returncode and report["ok"] and report["mode"] == "snapshot", "snapshot_verification")
    require(report["databaseSha256"] == meta["snapshotSha256"] and report["configSha256"] == meta["configSha256"],
            "manifest_digest")
    return {"ok": True, "published": args.out is not None, "accounts": report["scope"]["accounts"],
            "devices": report["scope"]["devices"], "enabledSelections": report["scope"]["enabledSelections"],
            "learningKey": bool(report["tables"].get("td_learning_secret")),
            "confirmed": report["settlement"]["confirmed"], "pending": report["settlement"]["pending"],
            "unresolvedReceipts": report["risks"]["unresolvedReceipts"], "idleBlockers": len(report["idleBlockers"])}


def publish(staged, target):
    libc = ctypes.CDLL(None, use_errno=True)
    source, destination = os.fsencode(staged), os.fsencode(target)
    if sys.platform == "darwin":
        result = libc.renamex_np(source, destination, 4)  # RENAME_EXCL
    elif sys.platform == "linux":
        result = libc.renameat2(-100, source, -100, destination, 1)  # RENAME_NOREPLACE
    else:
        raise Invalid("unsupported_platform")
    require(result == 0, "publish_failed")


def main(args):
    parent = None
    if args.out is not None:
        target = args.out.absolute()
        parent = target.parent
        info = parent.lstat()
        require(parent.resolve(strict=True) == parent and stat.S_ISDIR(info.st_mode) and
                info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700, "unsafe_output_parent")
        require(not os.path.lexists(target), "output_exists")
    with tempfile.TemporaryDirectory(dir=parent) as work:
        staged = Path(work).resolve() / "verified"
        staged.mkdir(mode=0o700)
        with tempfile.TemporaryFile(dir=work) as clear:
            recipient = decrypt(args, clear)
            report = verify(staged, clear, recipient, args)
        if args.out is not None:
            publish(staged, target)
    return report


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(main(options())))
    except (Exception, KeyboardInterrupt) as error:
        print(json.dumps({"ok": False, "error": str(error) if isinstance(error, Invalid) else "unseal_failed"}))
        raise SystemExit(1)
