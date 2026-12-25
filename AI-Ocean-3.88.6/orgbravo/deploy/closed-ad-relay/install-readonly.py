#!/usr/bin/env python3
"""Install or revoke one dedicated, read-only Account Relay on Ubuntu."""

import argparse
import base64
import binascii
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shlex
import stat
import subprocess
import sys
import tempfile
import time


NAME = "ai-ocean-closed-ad-relay"
TENANTS = {"orgalpha": "d", "orgbravo": "t"}
KEY_TYPES = {
    "ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521",
    "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com",
}
PRIVATE_LIMIT = 1024 * 1024
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class InstallError(Exception):
    pass


def numeric_id(value):
    if re.fullmatch(r"[1-9][0-9]{0,18}", value) and int(value) <= (1 << 63) - 1:
        return value
    raise argparse.ArgumentTypeError("expected a complete positive decimal ID in the int64 range")


class Layout:
    def __init__(self, company, account_id, root=Path("/")):
        self.root = root
        self.company = company
        self.account_id = account_id
        self.user = f"oe-ad-{TENANTS[company]}-{account_id}"
        self.run_user = f"oe-q-{company}"
        self.etc = root / "etc" / NAME
        self.opt = root / "opt" / NAME
        self.local = root / "var/lib" / NAME
        self.relay = self.opt / "relay.py"
        self.policy = self.etc / company / account_id / "config.json"
        self.shell = self.opt / "shells" / self.user
        self.state = self.local / company / account_id
        self.home = self.local / "ssh" / company / account_id
        self.keys = self.home / ".ssh" / "authorized_keys"
        self.sudoers = root / "etc/sudoers.d" / self.user
        self.registry = self.etc / ".installed"
        self.manifest = self.registry / f"{self.user}.json"
        self.socket = root / "run" / f"oe-delivery-{company}.sock"

    @property
    def relay_args(self):
        return ["/usr/bin/python3", "-ISB", str(self.relay), str(self.policy), str(self.state)]

    @property
    def command(self):
        return shlex.join(["/usr/bin/sudo", "-n", "-u", self.run_user, "-g", self.run_user, "--", *self.relay_args])

    @property
    def sudo_rule(self):
        return (f"{self.user} ALL=({self.run_user}:{self.run_user}) NOPASSWD: NOSETENV: "
                f"{shlex.join(self.relay_args)}\n").encode("ascii")

    @property
    def shell_source(self):
        return ("#!/bin/sh\n"
                f"[ \"$#\" -eq 2 ] && [ \"$1\" = '-c' ] && [ \"$2\" = {shlex.quote(self.command)} ] || exit 126\n"
                "umask 077\n"
                f"exec /usr/bin/env -i {self.command}\n").encode("ascii")


def encoded(value):
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("utf-8")


def sha(value):
    return hashlib.sha256(value).hexdigest()


def directory(path, uid, gid, mode, *, create=True):
    if create:
        try:
            path.mkdir(mode)
        except FileExistsError:
            pass
        else:
            os.chown(path, uid, gid, follow_symlinks=False)
            os.chmod(path, mode)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, mode):
        raise InstallError(f"unexpected directory owner or permissions at {path}")


def trusted_parent(path, root, uid):
    while path != root:
        parent = path
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) & 0o022:
            raise InstallError(f"installation parent is not protected: {parent}")
        path = path.parent


def regular(path, limit=PRIVATE_LIMIT, *, owner=None, mode=None):
    with os.fdopen(os.open(path, FILE_FLAGS), "rb") as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_size > limit or
                owner is not None and ((info.st_uid, info.st_gid) != owner or info.st_nlink != 1) or
                mode is not None and stat.S_IMODE(info.st_mode) != mode):
            raise InstallError(f"unsafe file type, owner, size or mode at {path}")
        data = source.read(limit + 1)
        if len(data) != info.st_size:
            raise InstallError(f"file changed while reading {path}")
        return data


def publish(path, data, owner, mode, *, validate=None):
    try:
        current = regular(path, owner=owner, mode=mode)
    except FileNotFoundError:
        current = None
    if current is not None:
        if current != data:
            raise InstallError(f"refusing to replace existing content at {path}")
        return False
    handle, name = tempfile.mkstemp(prefix=".relay-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(handle, "wb") as target:
            os.fchown(target.fileno(), *owner)
            os.fchmod(target.fileno(), mode)
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        if validate is not None:
            validate(temporary)
        os.link(temporary, path)
    finally:
        temporary.unlink()
    sync_directory(path.parent)
    return True


def sync_directory(path):
    handle = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def public_key(path):
    if path.suffix != ".pub":
        raise InstallError("provide an OpenSSH public key file ending in .pub")
    try:
        lines = regular(path, 8192).decode("utf-8").strip().splitlines()
        fields = lines[0].split() if len(lines) == 1 else []
        if len(fields) < 2 or fields[0] not in KEY_TYPES:
            raise ValueError
        key = base64.b64decode(fields[1], validate=True)
        label_length = int.from_bytes(key[:4], "big")
        if key[4:4 + label_length] != fields[0].encode("ascii") or len(key) <= 4 + label_length:
            raise ValueError
        validated = subprocess.run(
            ["/usr/bin/ssh-keygen", "-l", "-E", "sha256", "-f", "-"],
            input=f"{fields[0]} {fields[1]}\n", text=True, capture_output=True, timeout=3, check=False,
        )
        if validated.returncode != 0:
            raise ValueError
    except (UnicodeError, ValueError, binascii.Error) as error:
        raise InstallError("expected exactly one valid, plain OpenSSH public key") from error
    return f"{fields[0]} {fields[1]}"


def requested_files(args, layout):
    relay = regular(args.relay)
    try:
        compile(relay, "relay.py", "exec")
    except (SyntaxError, ValueError) as error:
        raise InstallError("relay source failed Python syntax validation") from error
    policy = encoded({
        "version": 1, "company": layout.company, "accountId": layout.account_id, "edition": "marketing",
        "appId": args.app_id, "mode": "read", "sourceProjectId": args.source_project_id,
        "sourcePromotionId": args.source_promotion_id,
    })
    key_line = f'restrict,no-pty,command="{layout.command}" {public_key(args.public_key)}\n'.encode("ascii")
    return {"relay": relay, "policy": policy, "key": key_line, "sudoers": layout.sudo_rule}


def entries(path):
    return {item.name for item in path.iterdir()}


class Ubuntu:
    def run(self, *command, allowed=(0,)):
        result = subprocess.run(
            command, stdin=subprocess.DEVNULL, encoding="utf-8", capture_output=True,
            env={"PATH": "/usr/sbin:/usr/bin:/bin", "LANG": "C"}, timeout=15, check=False,
        )
        if result.returncode not in allowed:
            raise InstallError(f"{Path(command[0]).name} failed with exit status {result.returncode}")
        return result

    def check_sshd(self, layout):
        output = self.run("/usr/sbin/sshd", "-T", "-C", f"user={layout.user},host=localhost,addr=127.0.0.1").stdout
        settings = dict(line.split(" ", 1) for line in output.splitlines() if " " in line)
        required = {"usepam": "yes", "strictmodes": "yes", "pubkeyauthentication": "yes",
                    "authorizedkeyscommand": "none", "trustedusercakeys": "none", "forcecommand": "none",
                    "hostbasedauthentication": "no", "gssapiauthentication": "no", "kerberosauthentication": "no"}
        for option, value in required.items():
            if settings.get(option) != value:
                raise InstallError(f"effective sshd setting {option} does not support this enrollment")
        locations = set(settings.get("authorizedkeysfile", "").split())
        if ".ssh/authorized_keys" not in locations or locations - {".ssh/authorized_keys", ".ssh/authorized_keys2"}:
            raise InstallError("effective sshd must read only the dedicated account's .ssh key files")
        accepted = [value for line in output.splitlines() if line.startswith("acceptenv ") for value in line.split()[1:]]
        if set(accepted) - {"LANG", "LC_*"}:
            raise InstallError("effective sshd accepts environment variables outside LANG or LC_*")

    def user(self, username):
        try:
            return pwd.getpwnam(username)
        except KeyError:
            return None

    def group(self, name):
        try:
            return grp.getgrnam(name)
        except KeyError:
            return None

    def user_groups(self, user):
        return set(os.getgrouplist(user.pw_name, user.pw_gid)) - {user.pw_gid}

    def add_user(self, layout, comment):
        self.run("/usr/sbin/useradd", "--user-group", "--no-create-home", "--no-log-init",
                 "--home-dir", str(layout.home), "--shell", str(layout.shell),
                 "--password", "!", "--comment", comment, "--", layout.user)

    def verify_user(self, layout, user, comment):
        group = self.group(layout.user)
        if (user is None or group is None or user.pw_uid <= 0 or user.pw_gid <= 0 or
                group.gr_gid != user.pw_gid or group.gr_mem or user.pw_dir != str(layout.home) or
                user.pw_shell != str(layout.shell) or user.pw_gecos != comment or any(
                    row.pw_name != layout.user and (row.pw_uid == user.pw_uid or row.pw_gid == user.pw_gid)
                    for row in pwd.getpwall())):
            raise InstallError("existing Unix identity does not match this enrollment")
        status = self.run("/usr/bin/passwd", "--status", "--", layout.user).stdout.split()
        if len(status) < 2 or status[:2] != [layout.user, "L"]:
            raise InstallError("dedicated Unix user password is not locked")

    def socket_owner(self, layout):
        info = layout.socket.lstat()
        user = self.user(layout.run_user)
        group = self.group(layout.run_user)
        if (not stat.S_ISSOCK(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or user is None or
                group is None or (user.pw_uid, user.pw_gid) != (info.st_uid, info.st_gid) or
                group.gr_gid != user.pw_gid or min(user.pw_uid, user.pw_gid) == 0):
            raise InstallError("tenant socket must be mode 0600 and owned by the exact existing oe-q identity")
        return user

    def check_socket_access(self, layout):
        def can_connect(username):
            result = self.run("/usr/sbin/runuser", "-u", username, "--", "/usr/bin/test", "-w", str(layout.socket), allowed=(0, 1))
            return result.returncode == 0

        if not can_connect(layout.run_user) or can_connect(layout.user):
            raise InstallError("tenant service must have DAC access to the socket and the SSH user must not")

    def validate_rule(self, source):
        self.run("/usr/sbin/visudo", "-cf", str(source))

    def check_sudo(self, layout):
        result = self.run("/usr/bin/sudo", "-n", "-l", "-U", layout.user)
        lines = result.stdout.splitlines()
        header = rf"User {re.escape(layout.user)} may run the following commands on .+:"
        sections = [index for index, line in enumerate(lines) if re.fullmatch(header, line.strip())]
        entries = {line.strip() for line in lines[sections[0] + 1:] if line.strip()} if len(sections) == 1 else set()
        runas = re.escape(layout.run_user)
        command = re.escape(shlex.join(layout.relay_args))
        pattern = rf"\({runas}\s*:\s*{runas}\)\s+((?:NOPASSWD|NOSETENV):\s+){{2}}{command}"
        if len(entries) != 1:
            raise InstallError("sudo does not expose exactly one restricted tenant command for the new account")
        entry = entries.pop()
        if not re.fullmatch(pattern, entry) or not {"NOPASSWD:", "NOSETENV:"} <= set(entry.split()):
            raise InstallError("sudo does not expose exactly one restricted tenant command for the new account")
        self.run("/usr/bin/sudo", "-n", "-l", "-U", layout.user, "-u", layout.run_user, "-g", layout.run_user,
                 "--", *layout.relay_args)

    def end_sessions(self, uid):
        self.run("/usr/bin/pkill", "-TERM", "-U", str(uid), allowed=(0, 1))
        for _ in range(10):
            if self.run("/usr/bin/pgrep", "-U", str(uid), allowed=(0, 1)).returncode == 1:
                return
            time.sleep(0.1)
        self.run("/usr/bin/pkill", "-KILL", "-U", str(uid), allowed=(0, 1))


class Deployment:
    def __init__(self, layout, system, admin=(0, 0)):
        self.layout = layout
        self.system = system
        self.admin = admin

    def registry_lock(self, *, create):
        path = self.layout
        trusted_parent(path.etc.parent, path.root, self.admin[0])
        directory(path.etc, *self.admin, 0o755, create=create)
        directory(path.registry, *self.admin, 0o700, create=create)
        lock = os.open(path.registry / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        stream = os.fdopen(lock, "r+b")
        try:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or (info.st_uid, info.st_gid) != self.admin or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
                raise InstallError("invalid deployment lock")
            fcntl.flock(lock, fcntl.LOCK_EX)
        except BaseException:
            stream.close()
            raise
        return stream

    def record(self):
        path = self.layout
        try:
            record = json.loads(regular(path.manifest, 8192, owner=self.admin, mode=0o600))
        except FileNotFoundError:
            return None
        if (not isinstance(record, dict) or record.get("version") != 1 or
                record.get("user") != path.user or record.get("company") != path.company or
                record.get("accountId") != path.account_id or
                not isinstance(record.get("nonce"), str) or not re.fullmatch(r"[0-9a-f]{32}", record["nonce"])):
            raise InstallError("invalid enrollment record")
        return record

    def identity(self, record):
        path = self.layout
        user = self.system.user(path.user)
        self.system.verify_user(path, user, self.comment(record))
        identity = encoded({"uid": user.pw_uid, "gid": user.pw_gid})
        publish(path.manifest.with_suffix(".identity"), identity, self.admin, 0o600)
        return user

    def comment(self, record):
        return f"AI-Ocean read-only relay {self.layout.user} {record['nonce']}"

    def install(self, files):
        path = self.layout
        system = self.system
        system.check_sshd(path)
        runner = system.socket_owner(path)
        desired = {"version": 1, "company": path.company, "accountId": path.account_id, "user": path.user,
                   "runUser": path.run_user, "runUid": runner.pw_uid, "runGid": runner.pw_gid,
                   **{field: sha(data) for field, data in files.items()}}
        with self.registry_lock(create=True):
            record = self.record()
            if record is None:
                if system.user(path.user) is not None or system.group(path.user) is not None or any(
                        os.path.lexists(item) for item in (path.policy.parent, path.home, path.state, path.shell, path.sudoers,
                                                             path.manifest.with_suffix(".identity"))):
                    raise InstallError("existing account or account directories are outside our enrollment registry")
                record = {**desired, "nonce": secrets.token_hex(16)}
            elif {key: value for key, value in record.items() if key != "nonce"} != desired:
                raise InstallError("requested configuration, public key or relay differs from the existing enrollment")

            for parent in (path.opt.parent, path.local.parent, path.sudoers.parent):
                trusted_parent(parent, path.root, self.admin[0])
            for item in (path.opt, path.shell.parent, path.local, path.local / "ssh", path.home.parent,
                         path.state.parent, path.policy.parent.parent):
                directory(item, *self.admin, 0o755)
            publish(path.relay, files["relay"], self.admin, 0o644)
            publish(path.manifest, encoded(record), self.admin, 0o600)
            publish(path.shell, path.shell_source, self.admin, 0o755)
            if system.user(path.user) is None:
                if system.group(path.user) is not None or os.path.lexists(path.manifest.with_suffix(".identity")):
                    raise InstallError("missing dedicated account has unexpected existing identity metadata")
                system.add_user(path, self.comment(record))
            user = self.identity(record)
            if user.pw_uid == runner.pw_uid or user.pw_gid == runner.pw_gid or system.user_groups(user):
                raise InstallError("SSH identity must be separate and have no supplementary groups")
            owner = (self.admin[0], user.pw_gid)
            policy_owner = (self.admin[0], runner.pw_gid)
            directory(path.policy.parent, *policy_owner, 0o750)
            publish(path.policy, files["policy"], policy_owner, 0o640)
            directory(path.home, *owner, 0o750)
            directory(path.keys.parent, *owner, 0o750)
            if entries(path.home) != {".ssh"} or entries(path.keys.parent) - {path.keys.name}:
                raise InstallError("dedicated account has unexpected SSH files")
            directory(path.state, runner.pw_uid, runner.pw_gid, 0o700)
            system.check_socket_access(path)
            published = publish(path.sudoers, files["sudoers"], self.admin, 0o440, validate=system.validate_rule)
            try:
                system.check_sudo(path)
                publish(path.keys, files["key"], owner, 0o640)
            except BaseException:
                if published:
                    path.sudoers.unlink()
                    sync_directory(path.sudoers.parent)
                raise
            return {"uid": user.pw_uid, "gid": user.pw_gid, "runUid": runner.pw_uid, "runGid": runner.pw_gid}

    def uninstall(self):
        path = self.layout
        system = self.system
        if not os.path.lexists(path.registry):
            return {"changed": False}
        with self.registry_lock(create=False):
            record = self.record()
            if record is None:
                return {"changed": False}
            if system.user(path.user) is None and not os.path.lexists(path.manifest.with_suffix(".identity")):
                return {"changed": False}
            user = self.identity(record)
            owner = (self.admin[0], user.pw_gid)
            revoke = []
            if os.path.lexists(path.keys):
                trusted_parent(path.home.parent, path.root, self.admin[0])
                directory(path.home, *owner, 0o750, create=False)
                directory(path.keys.parent, *owner, 0o750, create=False)
                key = regular(path.keys, 8192, owner=owner, mode=0o640)
                if sha(key) != record.get("key"):
                    raise InstallError("refusing to remove a key that differs from this enrollment")
                revoke.append(path.keys)
            if os.path.lexists(path.sudoers):
                trusted_parent(path.sudoers.parent, path.root, self.admin[0])
                rule = regular(path.sudoers, 8192, owner=self.admin, mode=0o440)
                if sha(rule) != record.get("sudoers"):
                    raise InstallError("refusing to remove a sudo rule that differs from this enrollment")
                revoke.append(path.sudoers)
            for item in revoke:
                item.unlink()
                sync_directory(item.parent)
            system.end_sessions(user.pw_uid)
            return {"changed": bool(revoke), "uid": user.pw_uid, "gid": user.pw_gid}


def parse_args(argv=None):
    cli = argparse.ArgumentParser(description=__doc__)
    actions = cli.add_subparsers(dest="action", required=True)
    install = actions.add_parser("install", help="plan installation or enable one read-only account")
    uninstall = actions.add_parser("uninstall", help="revoke one account and retain its ledger")
    for action in (install, uninstall):
        action.add_argument("--company", required=True, choices=sorted(TENANTS))
        action.add_argument("--advertiser-id", required=True, type=numeric_id)
        execution = action.add_mutually_exclusive_group()
        execution.add_argument("--apply", action="store_true", help="make the displayed local changes as root")
        execution.add_argument("--dry-run", action="store_true", help="validate inputs without changing the host (default)")
    install.add_argument("--app-id", required=True, type=numeric_id)
    install.add_argument("--source-project-id", required=True, type=numeric_id)
    install.add_argument("--source-promotion-id", required=True, type=numeric_id)
    install.add_argument("--public-key", required=True, type=Path, help="single OpenSSH public key in a .pub file")
    install.add_argument("--relay", required=True, type=Path, help="trusted local relay.py source")
    return cli.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    path = Layout(args.company, args.advertiser_id)
    result = {"action": args.action, "mode": "read", "dryRun": not args.apply,
              "company": path.company, "accountId": path.account_id, "user": path.user,
              "policy": str(path.policy), "state": str(path.state), "sudoers": str(path.sudoers), "ledgerPreserved": True}
    try:
        files = requested_files(args, path) if args.action == "install" else None
        if files is not None:
            result.update(socket=str(path.socket), runUser=path.run_user, command=path.command,
                          relaySha256=sha(files["relay"]), policySha256=sha(files["policy"]))
        if args.apply:
            if not sys.platform.startswith("linux") or os.geteuid() != 0:
                raise InstallError("--apply requires root on Ubuntu")
            deployment = Deployment(path, Ubuntu())
            result.update(deployment.install(files) if files is not None else deployment.uninstall())
        print(json.dumps(result, sort_keys=True))
    except (InstallError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
