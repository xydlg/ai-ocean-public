"""Verify the official OAuth user before explicitly selecting a company's grant."""
import argparse
from contextlib import closing, contextmanager
import fcntl
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "oauth"))
import core
import health
from applications import require_application

CONFIG = Path("/etc/oceanengine-core")
STATE = Path("/var/lib/private")
PLATFORM_ROUTE = "/open_api/2/user/info/"
PIN = "OE_AUTHORIZED_PRINCIPAL"
VERIFIED = "OE_VERIFIED_GRANT"


class Refused(Exception):
    """Only program-defined messages are printable."""


def check(condition, code):
    if not condition:
        raise Refused(code)


def principal(app, uid):
    return hashlib.sha256(("oceanengine-user-v1:" + app + ":" + uid).encode("ascii")).hexdigest()


def identity_number(value):
    check(type(value) in (str, int) and re.fullmatch(r"[1-9][0-9]{0,18}", str(value)), "invalid_identity")
    return str(value)


def get_user_info(access):
    # Fixed host, TLS certificate validation, no proxy or redirects.
    with closing(http.client.HTTPSConnection("api.oceanengine.com", timeout=15)) as conn:
        conn.request("GET", PLATFORM_ROUTE, headers={"Access-Token": access})
        with conn.getresponse() as response:
            return response.status, response.read(65537)


def official_uid(app, access, get=get_user_info):
    status, raw = get(access)
    check(status == 200, "identity_http_" + str(status) if type(status) is int and 100 <= status <= 599 else "identity_http_error")
    check(len(raw) <= 65536, "invalid_identity_response")
    payload = json.loads(raw, object_pairs_hook=core.r.unique_keys)
    check(isinstance(payload, dict), "invalid_identity_response")
    code = payload.get("code")
    check(type(code) is int and -999999 <= code <= 999999, "invalid_identity_response")
    check(code == 0, "identity_platform_" + str(code))
    data = payload.get("data")
    check(isinstance(data, dict), "invalid_identity_response")
    check(identity_number(data.get("app_id")) == app, "official_app_mismatch")
    return identity_number(data.get("id"))


def parse_config(raw):
    # The installed file uses plain assignments. Preserve comments, order and all
    # other settings verbatim, and refuse ambiguous systemd quoting/continuations.
    lines = raw.decode("utf-8").splitlines(keepends=True)
    values = {}
    for line in lines:
        value = line.rstrip("\r\n")
        if not value.strip() or value.lstrip().startswith("#"):
            continue
        pair = re.fullmatch(r"([A-Z_][A-Z0-9_]*)=([^\s\"'\\]*)", value)
        check(pair and pair[1] not in values, "unsupported_app_env")
        values[pair[1]] = pair[2]
    return values, lines


def replace_config(path, config_fd, original, lines, updates):
    # Sibling directory lock serializes this tool. Also detect operator edits.
    updated = []
    remaining = dict(updates)
    for line in lines:
        key = line.partition("=")[0]
        updated.append(key + "=" + remaining.pop(key) + "\n" if key in remaining else line)
    content = "".join(updated)
    if content and not content.endswith("\n"):
        content += "\n"
    content += "".join(key + "=" + value + "\n" for key, value in remaining.items())
    fd, tmp = tempfile.mkstemp(prefix=".identity-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        check(health.read_file(config_fd, path.name, os.geteuid()) == original, "configuration_changed")
        os.replace(tmp, path)
        core.r.sync_dir(path.parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


@contextmanager
def lock_dir(path, exclusive):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def maintenance(tenant):
    for kind in ("timer", "service"):
        unit = "oe-core-renew@" + tenant + "." + kind
        result = subprocess.run(["/usr/bin/systemctl", "show", unit, "-p", "ActiveState", "--value"],
                                capture_output=True, text=True, timeout=5, check=True)
        check(result.stdout.strip() == "inactive", "pause_renew_timer_and_wait_for_service")


def evaluate(args, config, candidate, uid, expected_uid):
    current = config["OE_SELECTED_GRANT"]
    binding = config.get(PIN)
    verified = config.get(VERIFIED)
    if binding is not None or verified is not None:
        check(isinstance(binding, str) and re.fullmatch(r"[a-f0-9]{64}", binding) and verified == current,
              "existing_binding_inconsistent")
    signature = principal(config["OE_APP_ID"], uid)
    relation = "unregistered" if binding is None else ("same_user" if binding == signature else "different_user")
    if args.action == "check":
        return relation, {}
    if args.action == "enroll":
        check(candidate == current, "enroll_current_only")
        check(relation != "different_user", "current_user_changed")
        if relation == "same_user":
            return "already_enrolled", {}
    else:
        check(relation != "unregistered", "enroll_current_first")
        check(args.expect_current == current, "selection_changed")
        if args.action == "select":
            check(relation == "same_user", "different_user_requires_handoff")
        else:
            check(relation == "different_user" and candidate != current, "handoff_requires_different_user")
            check(uid == expected_uid, "expected_new_user_mismatch")
        if candidate == current:
            return "already_selected", {}
    return ("enrolled" if args.action == "enroll" else "selected"), {
        "OE_SELECTED_GRANT": candidate, VERIFIED: candidate, PIN: signature}


def perform(args, expected_uid=None, lookup=official_uid, *, config_root=CONFIG, state_root=STATE):
    tenant = args.tenant
    path = config_root / tenant / "app.env"
    for folder in (config_root, path.parent):
        info = folder.lstat()
        check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
              "unsafe_configuration_directory")
    state = state_root / ("oceanengine-" + tenant)
    with lock_dir(path.parent, args.action != "check") as cfg, health.directory(state, None, lock=True) as fd:
        raw = health.read_file(cfg, path.name, os.geteuid())
        config, lines = parse_config(raw)
        check(config.get("OE_TENANT") == tenant, "wrong_tenant")
        try:
            app = require_application(tenant, config.get("OE_APP_ID"))
        except ValueError as exc:
            raise Refused("wrong_tenant") from exc
        current = config["OE_SELECTED_GRANT"]
        name = getattr(args, "candidate", None) or current
        check(core.r.GRANT_NAME.fullmatch(name) and core.r.GRANT_NAME.fullmatch(current), "invalid_grant_name")
        owner = os.fstat(fd).st_uid
        grant = health.record(fd, name, owner)
        check(core.r.matches_application(grant, app), "candidate_app_mismatch")
        core.checked_pair(grant)
        now = time.time_ns() // 1_000_000
        projection = core.projection(grant, now)
        try:
            os.stat(".renewal", dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            with health.directory(".renewal", owner, parent=fd) as folder:
                check(health.journal(folder, owner, name, grant) is None, "unsettled_candidate")
        if args.action == "enroll":
            with health.directory(".delivery", owner, parent=fd) as folder:
                delivered = health.record(folder, "current.json", owner)
            checked = health.record(fd, ".checked", owner)
            check(delivered == projection and checked.get("selected") == name, "selected_grant_not_delivered")
        uid = lookup(app, projection["access_token"])
        status, updates = evaluate(args, config, name, uid, expected_uid)
        if updates:
            core.projection(grant, time.time_ns() // 1_000_000)
            if updates["OE_SELECTED_GRANT"] != current:
                maintenance(tenant)
            replace_config(path, cfg, raw, lines, updates)
        return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tenant", choices=core.TENANTS)
    sub = parser.add_subparsers(dest="action", required=True)
    check_cmd = sub.add_parser("check", help="check current or specified candidate; read-only")
    check_cmd.add_argument("candidate", nargs="?")
    sub.add_parser("enroll", help="bind the currently selected and delivered grant only")
    for name in ("select", "handoff"):
        cmd = sub.add_parser(name)
        cmd.add_argument("candidate")
        cmd.add_argument("--expect-current", required=True)
    args = parser.parse_args()
    try:
        check(os.geteuid() == 0, "root_required")
        expected = identity_number(getpass.getpass("New official user UID: ")) if args.action == "handoff" else None
        status = perform(args, expected)
        print(args.tenant, status)
        return 0
    except Refused as error:
        print(args.tenant, str(error), file=sys.stderr)
    except BlockingIOError:
        print(args.tenant, "busy", file=sys.stderr)
    except (Exception, KeyboardInterrupt):
        print(args.tenant, "identity_check_unavailable", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
