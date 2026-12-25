"""Single-writer OAuth lifecycle. Only renew can contact the provider."""
import argparse
import fcntl
import json
import os
import re
import stat
import sys
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from applications import require_application
import refresh as r

TENANTS = ("orgalpha", "orgbravo")
MAX_AGE = 35 * 60_000
MAX_TIMESTAMP_MS = 253402300799999
LIFETIMES = (("access_token", "expires_in"), ("refresh_token", "refresh_token_expires_in"))


def require(condition):
    if not condition:
        raise ValueError("invalid configuration or grant")


def private_dir(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o077 and info.st_uid == os.geteuid())


@contextmanager
def locked(directory, readonly):
    r.private_directory(directory)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, (fcntl.LOCK_SH if readonly else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def legacy_name(tenant, app):
    return r.fingerprint("legacy-" + tenant + ":" + require_application(tenant, app)) + ".json"


def create_only(path, data):
    # Same-filesystem link publishes complete bytes and refuses any existing destination.
    require(path.is_absolute())
    private_dir(path.parent)
    with tempfile.TemporaryDirectory(dir=path.parent) as work:
        tmp = Path(work) / "new"
        r.write_json(tmp, data)
        os.link(tmp, path)
        r.sync_dir(path.parent)


def checked_pair(record):
    require(all(r.token_present(record.get(k)) for k in ("access_token", "refresh_token")))


def legacy_grant(tenant, app, record, now):
    require_application(tenant, app)
    require(isinstance(record, dict) and record.get("business") == tenant)
    require(not {"tenant", "gateway_token"}.intersection(record))
    require(str(record.get("_app_id")) == app and str(record.get("app_id", app)) == app)
    checked_pair(record)
    saved = r.checked_time(record.get("_saved_at"))
    issued = int(saved.timestamp() * 1000)
    require(0 < issued <= now)
    grant = dict(app_id=app, business=tenant, source="legacy_" + tenant, received_at=saved.isoformat())
    for key, duration in LIFETIMES:
        ttl = record.get(duration)
        require(type(ttl) is int and ttl > 0)
        deadline = issued + ttl * 1000
        absolute = key + "_expires_at"
        orgalpha_access = tenant == "orgalpha" and key == "access_token"
        if orgalpha_access or absolute in record:
            value = record.get(absolute)
            # 企业甲旧写入器只把保存时间截到整秒，访问期限仍保留毫秒。
            tolerance = 999 if orgalpha_access and not saved.microsecond else 0
            require(type(value) is int and deadline <= value <= deadline + tolerance)
        grant[key] = record[key]
        grant[absolute] = deadline
    projection(grant, now)
    return grant


def import_legacy(directory, tenant, app, source, now):
    require(source.is_absolute())
    # LoadCredential is a read-only, per-unit mount with a systemd-managed ACL.
    if source == Path(os.environ.get("CREDENTIALS_DIRECTORY", "")) / "legacy":
        old = json.loads(credential_bytes(source, r.SIZE_LIMIT), object_pairs_hook=r.unique_keys)
    else:
        old = r.private_json(source)
    grant = legacy_grant(tenant, app, old, now)
    name = legacy_name(tenant, app)
    ensure_settled(directory, name, grant)
    create_only(directory / name, grant)


def export_legacy(path, tenant, grant, now):
    # Round deadlines down. Never extend a TTL during a rollback.
    start = now // 1000
    app = require_application(tenant, str(grant["app_id"]))
    require(r.matches_application(grant, app))
    data = dict(business=tenant, _app_id=app, _saved_at=datetime.fromtimestamp(start, timezone.utc).isoformat())
    for key, duration in LIFETIMES:
        data[key] = grant[key]
        data[duration] = grant[key + "_expires_at"] // 1000 - start
    if tenant == "orgalpha":
        data["access_token_expires_at"] = grant["access_token_expires_at"]
    legacy_grant(tenant, app, data, now)
    create_only(path, data)


def selected_grant(directory, name, app):
    require(r.GRANT_NAME.fullmatch(name))
    grant = r.private_json(directory / name)
    require(r.matches_application(grant, app))
    checked_pair(grant)
    return grant


def ensure_settled(directory, name, grant, *, allow_retry=False):
    # An interrupted publication may already have renamed the selected file.
    folder = directory / ".renewal"
    if not os.path.lexists(folder):
        return
    private_dir(folder)
    digest = r.fingerprint(grant["refresh_token"])
    require(not os.path.lexists(folder / ("spent-" + digest)))
    for path in folder.iterdir():
        if not r.GRANT_NAME.fullmatch(path.name):
            continue
        entry = r.private_json(path)
        if (allow_retry and path.stem == digest and entry.get("state") == "retry"
                and entry.get("code") in (None, 40100) and entry.get("app_id") == str(grant["app_id"])
                and type(entry.get("after")) is int and type(entry.get("attempt")) is int):
            continue
        destination = entry.get("fields", {}).get("refresh_token")
        if path.stem == digest or name in entry.get("members", ()) or destination == grant["refresh_token"]:
            raise ValueError("unresolved renewal")


def projection(grant, now):
    for key in ("access_token_expires_at", "refresh_token_expires_at"):
        value = grant.get(key)
        require(type(value) is int and now < value <= MAX_TIMESTAMP_MS)
    require(re.fullmatch(r"[!-~]{10,1024}", grant["access_token"]))
    return {k: grant[k] for k in ("app_id", "access_token", "access_token_expires_at")}


def credential_mode(path, info):
    if not info.st_mode & 0o077:
        return info.st_uid in (0, os.geteuid())
    return (info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o440
            and path.parent.parent == Path("/run/credentials")
            and path.parent.name.endswith(".service"))


def credential_bytes(path, limit):
    require(path.is_absolute() and path.resolve(strict=True) == path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and credential_mode(path, info))
        require(0 < info.st_size <= limit)
        data = stream.read(limit + 1)
        require(len(data) == info.st_size)
        return data


def secret():
    folder = Path(os.environ["CREDENTIALS_DIRECTORY"])
    require(folder.is_absolute())
    path = folder / "secret"
    value = credential_bytes(path, 4096).decode().rstrip("\r\n")
    require(value and value.strip() == value and all(c.isprintable() for c in value))
    return value


def delivery_version(tenant, data):
    app = require_application(tenant, data["app_id"])
    fields = [tenant, app, data["access_token"], data["access_token_expires_at"]]
    return r.fingerprint(json.dumps(fields, separators=(",", ":")))


def identity_digest(name, app, principal, grant):
    fields = [name, app, principal, grant["access_token"], grant["access_token_expires_at"],
              grant["refresh_token_expires_at"]]
    return r.fingerprint(json.dumps(fields, separators=(",", ":")))


def candidate_digest(name, app, principal, grant):
    scope = {k: grant[k] for k in r.SCOPE_FIELDS if k in grant}
    return r.version([identity_digest(name, app, principal, grant), grant["refresh_token"], scope])


def identity_matches(directory, name, app, principal, grant):
    path = directory / ".identity-verified"
    if not r.matches_application(grant, app) or not os.path.lexists(path):
        return False
    record = r.private_json(path)
    checked = record.get("checked_ms")
    require(type(checked) is int and 0 < checked <= r.milliseconds())
    if record.get("digest") != identity_digest(name, app, principal, grant):
        return False
    if "candidate" in record:
        return record["candidate"] == candidate_digest(name, app, principal, grant)
    # 旧核验凭据未绑定刷新令牌和授权范围，不能用于其后的轮换。
    rotated = grant.get("last_rotated_at")
    return (not any(k in grant for k in r.SCOPE_FIELDS)
            and (not rotated or int(r.checked_time(rotated).timestamp() * 1000) <= checked))


def pending_identity(directory, name, app, principal, grant):
    marker = r.private_json(directory / ".identity-pending")
    require(marker["selected"] == name and marker["state"] in ("pending", "blocked"))
    require(marker["candidate"] == candidate_digest(name, app, principal, grant))
    return marker


def withdraw(folder):
    if os.path.lexists(folder):
        private_dir(folder)
        (folder / "current.json").unlink(missing_ok=True)
        r.sync_dir(folder)


def deliver(directory, name, app, principal, grant, now):
    require(not os.path.lexists(directory / ".identity-pending"))
    require(selected_grant(directory, name, app) == grant)
    ensure_settled(directory, name, grant)
    require(identity_matches(directory, name, app, principal, grant))
    data = projection(grant, now)
    view = directory / ".delivery/current.json"
    private_dir(view.parent)
    r.write_json(directory / ".checked", dict(checked_ms=now, selected=name))
    if not os.path.lexists(view) or r.private_json(view) != data:
        r.write_json(view, data)


def confirm_identity(directory, name, app, principal, grant, verified, now):
    require(verified == principal and re.fullmatch(r"[a-f0-9]{64}", principal))
    require(selected_grant(directory, name, app) == grant)
    ensure_settled(directory, name, grant)
    projection(grant, now)
    record = dict(checked_ms=now, digest=identity_digest(name, app, principal, grant),
                  candidate=candidate_digest(name, app, principal, grant))
    r.write_json(directory / ".identity-verified", record)
    (directory / ".identity-pending").unlink(missing_ok=True)
    r.sync_dir(directory)


def preserve_on_retry(directory, name, app, principal, now, withdrawn):
    try:
        require(not os.path.lexists(directory / ".identity-pending"))
        grant = selected_grant(directory, name, app)
        journal = directory / ".renewal" / (r.fingerprint(grant["refresh_token"]) + ".json")
        private_dir(journal.parent)
        require(r.private_json(journal).get("state") == "retry")
        ensure_settled(directory, name, grant, allow_retry=True)
        require(identity_matches(directory, name, app, principal, grant))
        require(r.private_json(directory / ".checked")["selected"] == name)
        private_dir(directory / ".delivery")
        data = projection(grant, now)
        view = directory / ".delivery/current.json"
        if withdrawn:
            r.write_json(view, data)
        return r.private_json(view) == data
    except Exception:
        return False


def renew(directory, name, app, principal, exchange, clock):
    folder = directory / ".delivery"
    marker = directory / ".identity-pending"
    withdrawn = False

    def rotate(key, token):
        nonlocal withdrawn
        require(token == before["refresh_token"])
        withdrawn = os.path.lexists(folder / "current.json")
        withdraw(folder)
        return exchange(key, token)

    try:
        if not os.path.lexists(folder):
            folder.mkdir(mode=0o700)
            r.sync_dir(directory)
        private_dir(folder)
        before = selected_grant(directory, name, app)
        if os.path.lexists(marker):
            withdraw(folder)
            ensure_settled(directory, name, before)
            require(pending_identity(directory, name, app, principal, before)["state"] == "pending")
            projection(before, clock())
            print("renew verification_pending=1")
            return False
        approved = identity_matches(directory, name, app, principal, before)
        if not approved:
            withdraw(folder)
        rc = r.check(directory, secret(), None, rotate, clock, app, "renew", selected=name,
                     allow_rotation=approved)
        require(rc == 0)
        grant = selected_grant(directory, name, app)
        ensure_settled(directory, name, grant)
        now = clock()
        digest = candidate_digest(name, app, principal, grant)
        if not approved or digest != candidate_digest(name, app, principal, before):
            withdraw(folder)
            r.write_json(marker, dict(selected=name, candidate=digest, state="pending"))
            projection(grant, now)
            print("renew verification_pending=1")
            return False
        deliver(directory, name, app, principal, grant, now)
        return True
    except Exception:
        if not preserve_on_retry(directory, name, app, principal, clock(), withdrawn):
            withdraw(folder)
        raise


def manage(args, directory, app, exchange, clock):
    action = args.action
    if action == "legacy-name":
        print(legacy_name(args.tenant, app))
        return 0
    if action == "import-legacy":
        import_legacy(directory, args.tenant, app, Path(args.path), clock())
        print("imported_inactive")
        return 0
    name = os.environ.get("OE_SELECTED_GRANT", "")
    folder = directory / ".delivery"
    view = folder / "current.json"
    heartbeat = directory / ".checked"
    principal = os.environ.get("OE_AUTHORIZED_PRINCIPAL", "")
    if action == "renew" or "OE_VERIFIED_GRANT" in os.environ or "OE_AUTHORIZED_PRINCIPAL" in os.environ:
        valid = (os.environ.get("OE_VERIFIED_GRANT") == name and r.GRANT_NAME.fullmatch(name)
                 and re.fullmatch(r"[a-f0-9]{64}", principal))
        if not valid and action == "renew":
            withdraw(folder)
        require(valid)
    if action == "renew" and not renew(directory, name, app, principal, exchange, clock):
        return 0
    grant = selected_grant(directory, name, app)
    ensure_settled(directory, name, grant)
    now = clock()
    if action == "inspect":
        expiry = grant.get("refresh_token_expires_at")
        require(type(expiry) is int and now < expiry <= MAX_TIMESTAMP_MS)
        print(json.dumps(dict(tenant=args.tenant, refresh_minutes=(expiry-now)//60_000,
                              due=r.eligible_at(grant, now) <= now)))
        return 0
    require(not os.path.lexists(directory / ".identity-pending"))
    require(identity_matches(directory, name, app, principal, grant))
    data = projection(grant, now)
    if action == "export-legacy":
        destination = Path(args.path)
        require(destination.parent.resolve(strict=True) == directory)
        require(destination.name == ".rollback-" + args.tenant)
        export_legacy(destination, args.tenant, grant, now)
        print("exported_private_copy")
        return 0
    private_dir(folder)
    require(r.private_json(view) == data)
    last = r.private_json(heartbeat)
    age = now - last["checked_ms"]
    require(last["selected"] == name and 0 <= age <= MAX_AGE)
    remaining = [(grant[k + "_expires_at"] - now) // 60_000 for k in ("access_token", "refresh_token")]
    urgent = min(remaining) < 30
    print(json.dumps(dict(tenant=args.tenant, status="expiry_warning" if urgent else "ok",
                          access_minutes=remaining[0], refresh_minutes=remaining[1], check_age_seconds=age//1000)))
    return int(urgent)


def main(argv=None, *, exchange=r.call_provider, clock=r.milliseconds):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tenant", choices=TENANTS)
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("renew", "status", "inspect", "legacy-name", "import-legacy", "export-legacy"):
        child = sub.add_parser(action)
        if action in ("import-legacy", "export-legacy"):
            child.add_argument("path")
    args = parser.parse_args(argv)
    try:
        require(os.environ.get("OE_TENANT") == args.tenant)
        app = r.configured_app_id()
        directory = Path(os.environ["STATE_DIRECTORY"])
        require(directory.is_absolute())
        # DynamicUser may expose a root-managed /var/lib symlink to /var/lib/private.
        directory = directory.resolve(strict=True)
        with locked(directory, args.action in ("status", "inspect", "legacy-name")):
            return manage(args, directory, app, exchange, clock)
    except BlockingIOError:
        print("busy", file=sys.stderr)
        return 2
    except Exception as error:
        print(args.tenant, args.action, "failed", type(error).__name__, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
