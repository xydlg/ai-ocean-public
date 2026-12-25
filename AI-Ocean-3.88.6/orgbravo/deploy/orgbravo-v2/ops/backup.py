import fcntl
import hashlib
import io
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

CENTER = "ai-ocean-orgbravo-v2"
SNAPSHOT = re.compile(r"orgbravo-([1-9][0-9]{0,15})-([a-f0-9]{64})\.sqlite")
ARCHIVE = re.compile(r"td-center-v1-([1-9][0-9]{12,15})-([a-f0-9]{64})-([a-f0-9]{64})\.cms")
WEEK = 7 * 24 * 3600 * 1000


class Invalid(Exception):
    pass


def require(valid, reason):
    if not valid:
        raise Invalid(reason)


def directory(path, owner, modes=None):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner and path.resolve(strict=True) == path and
            not info.st_mode & 0o022 and (modes is None or stat.S_IMODE(info.st_mode) in modes), "unsafe_directory")


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns


@contextmanager
def checked(path, owner, modes):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == owner and
                stat.S_IMODE(info.st_mode) in modes and info.st_size > 0, "unsafe_file")
        yield handle
        require(identity(info) == identity(os.fstat(descriptor)) == identity(path.lstat()), "input_changed")


def sha256(handle):
    handle.seek(0)
    return hashlib.file_digest(handle, "sha256").hexdigest()


def release(root, owner):
    current = root / "current"
    info = current.lstat()
    require(stat.S_ISLNK(info.st_mode) and info.st_uid == owner, "unsafe_release")
    match = re.fullmatch(r"releases/([0-9a-f]{64})", os.readlink(current))
    require(match, "invalid_release")
    directory(root / "releases" / match[1], owner)
    return match[1], identity(info)


def latest(folder):
    files = sorted((int(m[1]), m[2], path) for path in folder.iterdir() if (m := SNAPSHOT.fullmatch(path.name)))
    require(files and (len(files) == 1 or files[-1][0] != files[-2][0]), "missing_or_ambiguous_snapshot")
    path = files[-1][2]
    require(not any(os.path.lexists(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")),
            "snapshot_sidecar")
    return files[-1]


def trusted(path, owner):
    info = path.lstat()
    require(info.st_uid in (0, owner) and not info.st_mode & 0o022 and
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "untrusted_program")
    return path


def verify_config(app, version, raw, owner):
    runtime = app / "runtime/v24.24.0"
    source = app / "releases" / version / "src"
    for path in (runtime.parent, runtime, runtime / "bin", source):
        directory(path, owner)
    node = trusted(runtime / "bin/node", owner)
    require(os.access(node, os.X_OK), "untrusted_program")
    for path in source.rglob("*"):
        if stat.S_ISDIR(path.lstat().st_mode):
            directory(path, owner)
        else:
            trusted(path, owner)
    module = trusted(source / "orgbravo/server-config.mjs", owner)
    check = """const {readServerConfig} = await import(process.argv[1]);
    const config = await readServerConfig(process.argv[2]);
    if (config.directory !== process.argv[3]) process.exit(1);"""
    with tempfile.NamedTemporaryFile(prefix=".td-config-") as copy:
        copy.write(raw)
        copy.flush()
        path = Path(copy.name).resolve(strict=True)
        result = subprocess.run([node, "--permission", f"--allow-fs-read={source}", f"--allow-fs-read={path}",
                                 "--input-type=module", "-e", check, module.as_uri(), path, f"/var/lib/{CENTER}"],
                                env={"LC_ALL": "C"}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
        require(not result.returncode, "invalid_config")


def verify(snapshot, config, manifest):
    verifier = trusted(Path(__file__).resolve().with_name("verify-state.py"), os.geteuid())
    command = [sys.executable, "-I", "-B", verifier, "--snapshot", snapshot, "--config", config]
    result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=1800)
    require(not result.returncode, "snapshot_verification")
    report = json.loads(result.stdout)
    require(report["ok"] and report["mode"] == "snapshot", "snapshot_verification")
    require(report["databaseSha256"] == manifest["snapshotSha256"] and
            report["configSha256"] == manifest["configSha256"], "manifest_digest")


def encrypt(openssl, cert, config, snapshot, manifest, output):
    cert.seek(0)
    command = [openssl, "cms", "-encrypt", "-binary", "-stream", "-outform", "DER", "-aes-256-gcm",
               "-recip", f"/dev/fd/{cert.fileno()}", "-keyopt", "rsa_padding_mode:oaep",
               "-keyopt", "rsa_oaep_md:sha256", "-keyopt", "rsa_mgf1_md:sha256"]
    metadata = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    snapshot.seek(0)
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.DEVNULL,
                          pass_fds=(cert.fileno(),)) as proc:
        with proc.stdin, tarfile.open(fileobj=proc.stdin, mode="w|gz") as archive:
            for name, source, size in (("manifest.json", io.BytesIO(metadata), len(metadata)),
                                       ("config.json", io.BytesIO(config), len(config)),
                                       (manifest["snapshot"], snapshot, os.fstat(snapshot.fileno()).st_size)):
                member = tarfile.TarInfo(name)
                member.size, member.mode = size, 0o600
                archive.addfile(member, source)
        require(proc.wait() == 0 and os.fstat(output.fileno()).st_size > 0, "encryption_failed")
    os.fsync(output.fileno())
    return sha256(output)


def history(folder):
    return sorted(((int(m[1]), m[2], m[3], path) for path in folder.iterdir()
                   if (m := ARCHIVE.fullmatch(path.name))), reverse=True)


def receipt(folder, snapshot_at, published_at):
    checked_at = time.time_ns() // 1_000_000
    require(snapshot_at <= published_at <= checked_at, "clock_reversed")
    target = folder / "last-success.json"
    if os.path.lexists(target):
        trusted(target, os.geteuid())
    with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False) as temp:
        path = Path(temp.name)
        try:
            json.dump({"snapshotAt": snapshot_at, "publishedAt": published_at, "checkedAt": checked_at}, temp)
            temp.flush()
            os.fchmod(temp.fileno(), 0o644)
            os.fsync(temp.fileno())
            os.replace(path, target)
        finally:
            path.unlink(missing_ok=True)
    fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(root, owner, service, openssl):
    now = time.time_ns() // 1_000_000
    app, settings = root / "opt" / CENTER, root / "etc" / CENTER
    state, output = root / "var/lib" / CENTER, root / "var/backups" / CENTER
    snapshots = state / "backups"
    status = state.with_name(CENTER + "-backup-status")
    for path in (root, app.parent, app, app / "releases", settings.parent, root / "var", state.parent, output.parent):
        directory(path, owner)
    directory(settings, owner, (0o700, 0o750))
    directory(state, service, (0o700,))
    directory(snapshots, service, (0o700,))
    directory(output, owner, (0o700,))
    directory(status, owner, (0o755,))
    directory(app / "ops", owner)
    openssl = trusted(Path(openssl).resolve(strict=True), owner)
    require(os.access(openssl, os.X_OK), "untrusted_program")
    with ExitStack() as stack:
        app_fd = os.open(app, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        stack.callback(os.close, app_fd)
        fcntl.flock(app_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fd = os.open(output, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        archives = history(output)
        require(not archives or archives[0][0] <= now, "clock_reversed")
        version = release(app, owner)
        at, digest, source = latest(snapshots)
        require(at <= now, "future_snapshot")
        require(at > now - WEEK, "stale_snapshot")
        with checked(settings / "config.json", service, (0o400, 0o600)) as conf, \
                checked(settings / "backup-recipient.crt", owner, (0o400,)) as cert, \
                checked(source, service, (0o600,)) as snapshot:
            raw = conf.read(512 * 1024 + 1)
            require(len(raw) <= 512 * 1024 and os.fstat(cert.fileno()).st_size <= 64 * 1024 and
                    os.fstat(snapshot.fileno()).st_size < 8 * 1024 ** 3, "input_size")
            verify_config(app, version[0], raw, owner)
            require(sha256(snapshot) == digest, "snapshot_digest")
            manifest = {"releaseSha256": version[0], "snapshotSha256": digest,
                        "configSha256": hashlib.sha256(raw).hexdigest(), "recipientSha256": sha256(cert)}
            verify(source, settings / "config.json", manifest)
            key = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
            changed = not archives or archives[0][1] != key
            if not changed:
                with checked(archives[0][3], owner, (0o600,)) as archive:
                    changed = sha256(archive) != archives[0][2]
            if changed:
                manifest.update(snapshot=source.name, createdAt=now)
                temp = stack.enter_context(tempfile.NamedTemporaryFile(dir=output, prefix=".td-encrypt-"))
                checksum = encrypt(openssl, cert, raw, snapshot, manifest, temp)
        require(version == release(app, owner) and latest(snapshots)[2] == source, "inputs_changed")
        if changed:
            final = output / f"td-center-v1-{now}-{key}-{checksum}.cms"
            os.link(temp.name, final)
            temp.close()
            os.fsync(fd)
            archives = history(output)
            require(archives[0][:3] == (now, key, checksum), "archive_not_latest")
        require(archives[0][0] > now - WEEK, "no_recent_archive")
        expired = [(path, sha) for i, (created, _, sha, path) in enumerate(archives)
                   if i >= 28 or created <= now - WEEK]
        damaged = False
        for path, expected in expired:
            try:
                with checked(path, owner, (0o600,)) as archive:
                    require(sha256(archive) == expected, "archive_digest")
                path.unlink()
            except (Invalid, OSError):
                damaged = True
        if expired:
            os.fsync(fd)
        require(not damaged, "archive_digest")
        receipt(status, at, archives[0][0])
        return {"ok": True, "published": changed, "retained": len(archives) - len(expired), "pruned": len(expired)}


if __name__ == "__main__":
    os.umask(0o077)
    try:
        require(os.geteuid() == 0, "root_required")
        print(json.dumps(run(Path("/"), 0, pwd.getpwnam("oe-q-orgbravo").pw_uid, "/usr/bin/openssl")))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc) if isinstance(exc, Invalid) else "backup_failed"}))
        raise SystemExit(1)
