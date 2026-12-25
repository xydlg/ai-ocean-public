import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "oauth"))
import core

CONFIG = Path("/etc/oceanengine-core")
LEGACY = Path("/etc/ads-daily/private")
SYSTEMD = Path("/etc/systemd/system")
BACKUP = Path("/opt/oceanengine-core/owner-handoff")
TIMERS = {"orgalpha": "ads-daily-orgalpha-refresh", "orgbravo": "ads-daily-refresh"}


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def command(*args):
    result = subprocess.run(args, capture_output=True, timeout=80)
    if result.returncode:
        raise RuntimeError("command_failed_" + args[0].split("/")[-1] + "_" + str(result.returncode))
    return result.stdout.decode().strip()


def system(*args):
    return command("systemctl", *args)


def atomic(path, data, owner, mode, replace):
    if not isinstance(data, bytes):
        data = data.encode()
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".oe-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            if owner:
                os.fchown(fd, owner.pw_uid, owner.pw_gid)
            os.fchmod(fd, mode)
            os.fsync(fd)
        if replace:
            os.replace(temp, path)
        else:
            os.link(temp, path)
            os.unlink(temp)
        core.r.sync_dir(path.parent)
    finally:
        Path(temp).unlink(missing_ok=True)


def private_read(path, user):
    check(path.resolve(strict=True) == path, "path_redirect")
    with os.fdopen(os.open(path, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
        st = os.fstat(stream.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == user.pw_uid
              and not st.st_mode & 0o077 and 0 < st.st_size <= core.r.SIZE_LIMIT, "unsafe_file")
        data = stream.read(st.st_size + 1)
        check(len(data) == st.st_size, "changed_file")
        return data


def decode(data):
    return json.loads(data.decode("utf-8-sig"), object_pairs_hook=core.r.unique_keys)


def official_identity(app, access):
    with contextlib.closing(http.client.HTTPSConnection("api.oceanengine.com", timeout=12)) as conn:
        conn.request("GET", "/open_api/2/user/info/", headers={"Access-Token": access})
        with conn.getresponse() as response:
            raw = response.read(65537)
            check(response.status == 200 and len(raw) <= 65536, "identity_http")
    payload = decode(raw)
    check(type(payload.get("code")) is int and payload["code"] == 0, "identity_rejected")
    data = payload["data"]
    uid = str(data["id"])
    check(str(data["app_id"]) == app and re.fullmatch(r"[1-9][0-9]{0,19}", uid), "wrong_identity")
    return hashlib.sha256(("oceanengine-user-v1:" + app + ":" + uid).encode()).hexdigest()


def socket_projection(tenant):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        channel.settimeout(6)
        channel.connect("/run/oe-core-grant-" + tenant + ".sock")
        with channel.makefile("rb") as source:
            return decode(source.read(16385))


def parse_environment(path):
    result = {}
    for line in path.read_text().splitlines():
        check(re.fullmatch(r"[A-Z_]+=[A-Za-z0-9._-]+", line), "bad_environment")
        k, v = line.split("=")
        check(k not in result, "duplicate_environment")
        result[k] = v
    return result


def registered(tenant, settings, raw, now):
    app = core.require_application(tenant, str(settings["oceanengine"]["app_id"]))
    secret = settings["oceanengine"]["secret"]
    check(core.r.token_present(secret) and len(secret) <= 4096, "app_config_invalid")
    grant = core.legacy_grant(tenant, app, raw, now)
    check(core.r.eligible_at(grant, now) - now > 10 * 60000, "renewal_window_too_close")
    return app, secret, grant


def encode(obj):
    return (json.dumps(obj, separators=(",", ":"), allow_nan=False) + "\n").encode()


@contextlib.contextmanager
def migration_lock(tenant):
    with (BACKUP / (tenant + ".lock")).open("a") as outer:
        fcntl.flock(outer, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock = LEGACY / (tenant + "-token.json.lock")
        fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
        try:
            st = os.fstat(fd)
            check(stat.S_ISREG(st.st_mode) and st.st_uid == pwd.getpwnam("ads-daily").pw_uid, "lock_unsafe")
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


class Transfer:
    def __init__(self, tenant):
        self.t = tenant
        self.env = CONFIG / tenant
        self.user = "oe-auth-" + tenant
        self.state = Path("/var/lib") / self.user
        self.old = TIMERS[tenant]
        self.timer = self.old + ".timer"
        self.source = LEGACY / (tenant + "-token.json")
        self.settings = LEGACY / (tenant + "-settings.json")
        self.grant_service = "oe-core-grant-" + tenant + "@.service"
        self.marker = self.env / "owns-renewal"
        self.renew = "oe-auth-renew@" + tenant
        self.health = "oe-auth-check@" + tenant
        self.undo = BACKUP / tenant
        self.previous_user = pwd.getpwnam("ads-daily")

    def active(self, unit):
        return system("show", unit, "--property=ActiveState", "--value") == "active"

    def files(self):
        check(not self.marker.exists(), "already_transferred")
        cfg = decode(private_read(self.settings, self.previous_user))
        raw = decode(private_read(self.source, self.previous_user))
        app, secret, grant = registered(self.t, cfg, raw, core.r.milliseconds())
        expected = {"OE_APP_ID": app, "OE_TENANT": self.t}
        check(parse_environment(self.env / "app.env") == expected, "config_mismatch")
        projection = core.projection(grant, core.r.milliseconds())
        check(socket_projection(self.t) == projection, "live_projection_mismatch")
        return app, secret, grant, projection

    def prepare(self):
        app, secret, grant, view = self.files()
        name = core.legacy_name(self.t, app)
        identity = official_identity(app, view["access_token"])
        check(self.active(self.timer) and not self.active(self.old + ".service"), "legacy_not_idle")
        check(not self.state.exists() and not self.undo.exists(), "already_staged")
        check(not (self.env / "secret").exists() and not (self.env / "selected.env").exists(), "configured")
        try:
            pwd.getpwnam(self.user)
        except KeyError:
            command("useradd", "--system", "--user-group", "--no-create-home", "--shell", "/sbin/nologin", self.user)
        owner = pwd.getpwnam(self.user)
        check(owner.pw_uid > 0 and owner.pw_shell.endswith("nologin"), "service_account")
        self.undo.mkdir(mode=0o700)
        self.state.mkdir(mode=0o700)
        os.chown(self.state, owner.pw_uid, owner.pw_gid)
        folder = self.state / ".delivery"
        folder.mkdir(mode=0o700)
        os.chown(folder, owner.pw_uid, owner.pw_gid)
        atomic(self.state / name, encode(grant), owner, 0o600, False)
        atomic(folder / "current.json", encode(view), owner, 0o600, False)
        atomic(self.state / ".checked", encode(dict(checked_ms=core.r.milliseconds(), selected=name)), owner, 0o600, False)
        atomic(self.env / "secret", secret, None, 0o600, False)
        flags = f"OE_SELECTED_GRANT={name}\nOE_VERIFIED_GRANT={name}\nOE_AUTHORIZED_PRINCIPAL={identity}\n"
        atomic(self.env / "selected.env", flags, None, 0o600, False)
        for item in (self.grant_service, self.old + ".service", self.timer):
            atomic(self.undo / item, (SYSTEMD / item).read_bytes(), None, 0o600, False)
        self.verify_candidate()
        print(self.t, "ready", "identity_verified", "same_projection", "no_provider_refresh")

    def verify_candidate(self):
        app, secret, grant, view = self.files()
        owner = pwd.getpwnam(self.user)
        selection = parse_environment(self.env / "selected.env")
        name = core.legacy_name(self.t, app)
        check(selection["OE_SELECTED_GRANT"] == selection["OE_VERIFIED_GRANT"] == name, "selection_mismatch")
        check(private_read(self.env / "secret", pwd.getpwnam("root")).decode() == secret, "secret_changed")
        check(decode(private_read(self.state / name, owner)) == grant, "grant_changed")
        check(decode(private_read(self.state / ".delivery/current.json", owner)) == view, "view_changed")
        check((SYSTEMD / self.grant_service).read_bytes() == (self.undo / self.grant_service).read_bytes(),
              "projection_unit_changed")
        return view

    def activate(self):
        view = self.verify_candidate()
        check(self.active(self.timer) and system("show", self.old + ".service", "-p", "ActiveState", "--value")
              == "inactive", "legacy_busy")
        check(not self.active(self.renew + ".timer"), "renewal_already_active")
        for unit in (self.renew, self.health):
            check(system("show", unit + ".service", "-p", "LoadState", "--value") == "loaded", "units_missing")
        try:
            system("disable", "--now", self.timer)
            check(not self.active(self.old + ".service"), "legacy_busy")
            atomic(self.marker, b"core\n", None, 0o600, False)
            system("start", self.renew + ".service")
            system("start", self.health + ".service")
            check(view == decode(private_read(self.state / ".delivery/current.json", pwd.getpwnam(self.user))),
                  "candidate_changed")
            atomic(SYSTEMD / self.grant_service, (HERE / self.grant_service).read_bytes(), None, 0o644, True)
            system("daemon-reload")
            check(socket_projection(self.t) == view, "projection_changed")
            system("enable", "--now", self.renew + ".timer", self.health + ".timer")
            check(self.active(self.renew + ".timer") and not self.active(self.timer), "schedule_mismatch")
            check(socket_projection(self.t) == view, "live_mismatch")
        except BaseException:
            self.reverse()
            raise
        print(self.t, "core_active", "continuous_delivery", "single_owner")

    def reverse(self):
        for name in (self.renew, self.health):
            system("disable", "--now", name + ".timer")
            check(not self.active(name + ".service"), "busy")
        owner = pwd.getpwnam(self.user)
        selected = parse_environment(self.env / "selected.env")["OE_SELECTED_GRANT"]
        check(core.r.GRANT_NAME.fullmatch(selected), "unknown_selection")
        grant = decode(private_read(self.state / selected, owner))
        view = core.projection(grant, core.r.milliseconds())
        check(decode(private_read(self.state / ".delivery/current.json", owner)) == view, "unsettled")
        check(self.source.is_file() and self.settings.is_file(), "legacy_retired")
        app, _, previous = registered(self.t, decode(private_read(self.settings, self.previous_user)),
                                      decode(private_read(self.source, self.previous_user)), core.r.milliseconds())
        check(previous == grant and app == str(view["app_id"]), "cannot_restore_stale_grant")
        atomic(SYSTEMD / self.grant_service, (self.undo / self.grant_service).read_bytes(), None, 0o644, True)
        system("daemon-reload")
        check(socket_projection(self.t) == view, "restored_projection_mismatch")
        self.marker.unlink(missing_ok=True)
        system("enable", "--now", self.timer)
        print(self.t, "previous_owner_restored")

    def retire(self):
        check(self.marker.exists() and not self.active(self.timer) and self.active(self.renew + ".timer"),
              "owner_check_failed")
        check(not self.active(self.old + ".service"), "busy")
        system("start", self.health + ".service")
        view = socket_projection(self.t)
        check(view == decode(private_read(self.state / ".delivery/current.json", pwd.getpwnam(self.user))),
              "bad_delivery")
        check(parse_environment(self.env / "selected.env")["OE_AUTHORIZED_PRINCIPAL"] ==
              official_identity(view["app_id"], view["access_token"]), "wrong_principal")
        for path in (self.settings, self.source):
            if path.exists():
                check(not (self.undo / path.name).exists(), "duplicate_backup")
                private_read(path, self.previous_user)
                os.rename(path, self.undo / path.name)
                os.chown(self.undo / path.name, 0, 0)
        for unit in (self.old + ".service", self.timer):
            path = SYSTEMD / unit
            check((self.undo / unit).read_bytes() == path.read_bytes(), "unexpected_legacy_unit")
            path.unlink()
        core.r.sync_dir(self.undo)
        core.r.sync_dir(LEGACY)
        system("daemon-reload")
        check(socket_projection(self.t) == view, "projection_failed")
        print(self.t, "legacy_retired", "principal_verified")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("tenant", choices=core.TENANTS)
    parser.add_argument("action", choices=("prepare", "verify_candidate", "activate", "retire"))
    args = parser.parse_args()
    os.umask(0o077)
    check(os.geteuid() == 0 and ROOT == Path("/opt/oceanengine-core/independent-current").resolve(), "wrong_host_path")
    BACKUP.mkdir(exist_ok=True, mode=0o700)
    core.private_dir(BACKUP)
    with migration_lock(args.tenant):
        getattr(Transfer(args.tenant), args.action)()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("handoff_failed", type(error).__name__, str(error) if type(error) in (ValueError, RuntimeError)
              and re.fullmatch(r"[a-z_0-9-]+", str(error)) else "details_suppressed", file=sys.stderr)
        sys.exit(1)
