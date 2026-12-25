import argparse
from collections import Counter
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "oauth"))
sys.path.insert(0, str(ROOT / "deploy" / "independent"))
import core
from core import r, require
from handoff import official_identity


def environment(path):
    info = path.lstat()
    mask = 0o077 if path.name == "selected.env" else 0o022
    require(path.resolve(strict=True) == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    require(info.st_uid == os.geteuid() and not info.st_mode & mask and 0 < info.st_size <= 4096)
    data = path.read_bytes()
    values = {}
    for line in data.decode("ascii").splitlines():
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        require(sep and key not in values and value)
        values[key] = value
    return values


def configuration(directory, tenant):
    for path in (directory.parent, directory):
        info = path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022)
    app = environment(directory / "app.env")
    require(app.keys() == {"OE_TENANT", "OE_APP_ID"} and app["OE_TENANT"] == tenant)
    app_id = core.require_application(tenant, app["OE_APP_ID"])
    selected = environment(directory / "selected.env")
    current = selected["OE_SELECTED_GRANT"]
    require(r.GRANT_NAME.fullmatch(current))
    require(selected.keys() == {"OE_SELECTED_GRANT", "OE_VERIFIED_GRANT", "OE_AUTHORIZED_PRINCIPAL"})
    principal = selected["OE_AUTHORIZED_PRINCIPAL"]
    require(selected["OE_VERIFIED_GRANT"] == current and re.fullmatch("[a-f0-9]{64}", principal))
    return app_id, current, principal


@contextmanager
def service_user(account):
    uid, gid = os.geteuid(), os.getegid()
    if (uid, gid) == (account.pw_uid, account.pw_gid):
        yield
        return
    groups = os.getgroups()
    try:
        os.setgroups([])
        os.setegid(account.pw_gid)
        os.seteuid(account.pw_uid)
        yield
    finally:
        os.seteuid(uid)
        os.setegid(gid)
        os.setgroups(groups)


def candidate(state, tenant, app, name):
    require(r.GRANT_NAME.fullmatch(name))
    pending = state / ".pending"
    core.private_dir(pending)
    grant = core.selected_grant(pending, name, app)
    require(grant.get("business") == tenant and grant.get("source") == "browser_state_verified")
    now = r.milliseconds()
    received = int(r.checked_time(grant["received_at"]).timestamp() * 1000)
    require(0 < received <= now)
    core.projection(grant, now)
    require(r.eligible_at(grant, now) > now + 10 * 60000)
    core.ensure_settled(state, name, grant)
    return grant


def stage(state, app, name, grant):
    issues = Counter()
    groups = r.read_groups(state, r.milliseconds(), issues, app)
    require(not issues)
    aliases = groups.get(r.fingerprint(grant["refresh_token"]), [])
    require(all(member.name == name for member in aliases))
    target = state / name
    if os.path.lexists(target):
        # A previous attempt can have completed staging before selected.env was committed.
        require(r.private_json(target) == grant)
    else:
        core.create_only(target, grant)


def selection(name, principal, verified):
    require(r.GRANT_NAME.fullmatch(name))
    require(re.fullmatch("[a-f0-9]{64}", principal) and principal == verified)
    return f"OE_SELECTED_GRANT={name}\nOE_VERIFIED_GRANT={name}\nOE_AUTHORIZED_PRINCIPAL={principal}\n"


def commit(config, tenant, previous, content):
    fd, tmp = tempfile.mkstemp(dir=config, prefix=".selected-")
    try:
        with os.fdopen(fd, "w", encoding="ascii") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        require(configuration(config, tenant) == previous)
        os.replace(tmp, config / "selected.env")
        r.sync_dir(config)
    finally:
        Path(tmp).unlink(missing_ok=True)


@contextmanager
def state_lock(state, account, readonly):
    with ExitStack() as locks:
        with service_user(account):
            locks.enter_context(core.locked(state, readonly=readonly))
        yield


def publish_verified(config, state, account, tenant, name, previous, grant, verified):
    app, _, principal = previous
    content = selection(name, principal, verified)
    with service_user(account):
        require(candidate(state, tenant, app, name) == grant)
        stage(state, app, name, grant)
        core.projection(grant, r.milliseconds())
        core.withdraw(state / ".delivery")
    commit(config, tenant, previous, content)
    with service_user(account):
        core.confirm_identity(state, name, app, principal, grant, verified, r.milliseconds())
    try:
        with service_user(account):
            pending = state / ".pending"
            (pending / name).unlink()
            r.sync_dir(pending)
    except OSError:
        print("selected_pending_cleanup_required", file=sys.stderr)


def activate(config, state, account, tenant, name, expected):
    require(r.GRANT_NAME.fullmatch(name) and r.GRANT_NAME.fullmatch(expected) and name != expected)
    with state_lock(state, account, readonly=False):
        previous = configuration(config, tenant)
        app, current, _ = previous
        require(current == expected)
        with service_user(account):
            core.selected_grant(state, current, app)
            grant = candidate(state, tenant, app, name)
        verified = official_identity(app, grant["access_token"])
        publish_verified(config, state, account, tenant, name, previous, grant, verified)


def pending_records(state, tenant, app):
    pending = state / ".pending"
    core.private_dir(pending)
    for path in sorted(pending.iterdir()):
        if not r.GRANT_NAME.fullmatch(path.name):
            continue
        result = {"name": path.name, "valid": False}
        try:
            grant = candidate(state, tenant, app, path.name)
            stamp = r.checked_time(grant["received_at"])
            result.update(valid=True, received_at=stamp.isoformat())
        except (ValueError, KeyError, TypeError, OSError, RecursionError, OverflowError):
            pass
        yield result


def inventory(config, state, account, tenant):
    with state_lock(state, account, readonly=True):
        app, current, _ = configuration(config, tenant)
        with service_user(account):
            entries = list(pending_records(state, tenant, app))
    return {"tenant": tenant, "current": current, "pending": entries}


def require_paused(tenant):
    for kind in ("timer", "service"):
        unit = "oe-auth-renew@" + tenant + "." + kind
        status = subprocess.run(["/usr/bin/systemctl", "show", unit, "-p", "ActiveState", "--value"],
                                capture_output=True, text=True, check=True, timeout=5)
        if status.stdout.strip() != "inactive":
            raise BlockingIOError()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("tenant", choices=core.TENANTS)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list")
    select = actions.add_parser("select")
    select.add_argument("candidate")
    select.add_argument("--expect-current", required=True)
    select.add_argument("--confirm-reviewed", action="store_true", required=True,
                        help="已独立核验授权人、账户范围及业务权限")
    args = parser.parse_args()
    try:
        require(os.geteuid() == 0)
        tenant = args.tenant
        account = pwd.getpwnam("oe-auth-" + tenant)
        require(account.pw_uid != 0)
        config = Path("/etc/oceanengine-core") / tenant
        state = Path("/var/lib") / account.pw_name
        if args.action == "list":
            print(json.dumps(inventory(config, state, account, tenant)))
        else:
            owner = (config / "owns-renewal").lstat()
            require(stat.S_ISREG(owner.st_mode) and owner.st_uid == 0 and not owner.st_mode & 0o022)
            require_paused(tenant)
            activate(config, state, account, tenant, args.candidate, args.expect_current)
            print("selected_pending_delivery")
        return 0
    except BlockingIOError:
        print("busy: pause renewal timer and wait for renewal to finish", file=sys.stderr)
        return 2
    except Exception:
        print("selection_unconfirmed: check configuration, current grant and candidate", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
