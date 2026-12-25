"""Publish the report gateway's account intervals without roster labels."""

import argparse
import fcntl
import json
import os
import pwd
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from datetime import date
from itertools import groupby
from operator import itemgetter
from pathlib import Path
from select import select


CONFIG_DIR = Path("/etc/ads-daily")
STATE_DIR = Path("/var/lib/ads-daily")
DEFAULT_OUTPUT = Path("/var/lib/oceanengine-query/scope/accounts.json")
ACCOUNT_ID = re.compile(r"[1-9][0-9]{0,19}")
MAX_ACCOUNTS = 1000  # dashboard/bindings.py
MAX_ROSTER_BYTES = 4 * 1024 * 1024  # A full Orgbravo roster can contain escaped Unicode labels.
MAX_EXCLUSION_BYTES = 256 * 1024
MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024  # Also enforced by api/scope.mjs.
MAX_WORKER_BYTES = 4 * 1024 * 1024
WORKER_TIMEOUT = 8


def _valid_id(value):
    return isinstance(value, str) and ACCOUNT_ID.fullmatch(value) is not None


def _roster_entries(path, limit):
    with path.open("rb") as stream:
        contents = stream.read(limit + 1)
    if len(contents) > limit:
        raise ValueError("Roster is too large")
    entries = json.loads(contents.decode("utf-8-sig"))
    if not isinstance(entries, list) or len(entries) > MAX_ACCOUNTS:
        raise ValueError("Invalid roster")
    return entries


def _baseline(path):
    accounts = set()
    for entry in _roster_entries(path, MAX_ROSTER_BYTES):
        key = entry.get("id") if isinstance(entry, dict) else None
        if not _valid_id(key) or key in accounts:
            raise ValueError("Invalid or duplicate account ID")
        accounts.add(key)
    return accounts


def _effective_day(day):
    if not isinstance(day, str) or len(day) != 10 or date.fromisoformat(day).isoformat() != day:
        raise ValueError("Invalid roster change date")
    return day


def _exclusions(path):
    try:
        entries = _roster_entries(path, MAX_EXCLUSION_BYTES)
    except FileNotFoundError:
        return {}
    excluded = {}
    for entry in entries:
        if not isinstance(entry, dict) or entry.keys() != {"id", "effectiveFrom"}:
            raise ValueError("Invalid exclusion")
        key = entry["id"]
        if not _valid_id(key) or key in excluded:
            raise ValueError("Invalid or duplicate excluded account ID")
        excluded[key] = _effective_day(entry["effectiveFrom"])
    return excluded


def _database_changes(path):
    db_uri = path.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(db_uri, uri=True, timeout=5)) as db:
        # Read one committed view, including WAL, without selecting any labels.
        yield from db.execute("""SELECT effective_from, account_id, name IS NOT NULL
            FROM orgbravo_roster_changes ORDER BY effective_from, version""")


def _validated_changes(rows):
    previous_day = ""
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) != 3:
            raise ValueError("Invalid roster change")
        day, key, present = row
        if _effective_day(day) < previous_day:
            raise ValueError("Invalid roster change date")
        if not _valid_id(key) or type(present) is not int or present not in (0, 1):
            raise ValueError("Invalid roster change account ID or state")
        yield day, key, present
        previous_day = day


def _write_worker_output(path):
    sys.stdout.write("[")
    separator = ""
    for change in _validated_changes(_database_changes(path)):
        sys.stdout.write(separator + json.dumps(change, separators=(",", ":")))
        separator = ","
    sys.stdout.write("]\n")


def _read_worker_output(process):
    deadline = time.monotonic() + WORKER_TIMEOUT
    output = bytearray()
    fd = process.stdout.fileno()
    while len(output) <= MAX_WORKER_BYTES:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select([fd], [], [], remaining)[0]:
            raise TimeoutError("Roster reader timed out")
        chunk = os.read(fd, min(65536, MAX_WORKER_BYTES + 1 - len(output)))
        if not chunk:
            if process.wait(timeout=max(0, deadline - time.monotonic())) != 0:
                raise ValueError("Roster reader failed")
            return output
        output.extend(chunk)
    raise ValueError("Roster reader output is too large")


def _isolated_changes(path, username):
    try:
        account = pwd.getpwnam(username)
    except KeyError:
        raise ValueError("Unknown roster reader user") from None
    if account.pw_uid == 0 or account.pw_gid == 0:
        raise ValueError("Roster reader must use a non-root user and group")
    command = [sys.executable, "-ISB", str(Path(__file__).resolve()), "--_read-orgbravo-db", str(path.absolute())]
    # Only the DB path reaches the worker. IPC is limited to a bounded pipe.
    with subprocess.Popen(command, cwd="/", env={}, close_fds=True, umask=0o077,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          user=account.pw_uid, group=account.pw_gid, extra_groups=[]) as process:
        try:
            output = _read_worker_output(process)
        finally:
            if process.poll() is None:
                process.kill()
    # State bits are the only accepted JSON numbers in the worker protocol.
    rows = json.loads(output, parse_int={"0": 0, "1": 1}.get)
    if not isinstance(rows, list):
        raise ValueError("Invalid roster reader response")
    return rows


def _orgbravo_intervals(baseline, changes):
    # An absent start or end is unbounded. Each deletion day is exclusive.
    active_since = dict.fromkeys(baseline)
    history = {}
    for day, edits in groupby(_validated_changes(changes), key=itemgetter(0)):
        # The last revision on a day wins. Applying each revision as an
        # interval boundary would expose intermediate same-day states.
        latest = {key: present for _, key, present in edits}
        for key, present in latest.items():
            if present:
                active_since.setdefault(key, day)
            elif key in active_since:
                history.setdefault(key, []).append([active_since.pop(key), day])
        if len(active_since) > MAX_ACCOUNTS:
            raise ValueError("Effective roster is too large")
    for key, start in active_since.items():
        history.setdefault(key, []).append([start, None])
    return history


def _atomic_write(path, directory_fd, snapshot):
    contents = json.dumps(snapshot, separators=(",", ":"), sort_keys=True).encode("utf-8")
    if len(contents) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Snapshot is too large")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".scope-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(contents)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        os.fsync(directory_fd)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _publish(orgalpha, orgbravo, db, output, roster_user):
    db_path = db.resolve() if roster_user is None else Path(os.path.abspath(db))
    exclusions = orgalpha.with_suffix(".exclusions.json")
    if output.resolve() in {orgalpha.resolve(), exclusions.resolve(), orgbravo.resolve(), db_path}:
        raise ValueError("Snapshot path overlaps an input")
    directory_fd = os.open(output.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        # Serialize publishers from source reads to rename, without a lock file.
        fcntl.flock(directory_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        generated_at_ms = time.time_ns() // 1_000_000
        orgalpha_ids = _baseline(orgalpha)
        orgbravo_ids = _baseline(orgbravo)
        changes = _database_changes(db_path) if roster_user is None else _isolated_changes(db_path, roster_user)
        accounts = {"orgalpha": {}, "orgbravo": _orgbravo_intervals(orgbravo_ids, changes)}
        snapshot = {"version": 1, "generatedAtMs": generated_at_ms, "accounts": accounts}
        try:
            excluded = _exclusions(exclusions)
        except (OSError, ValueError, RecursionError):
            # Keep Orgbravo available without clearing conflicts with Orgalpha's inventory.
            for key in orgalpha_ids:
                accounts["orgbravo"].pop(key, None)
            _atomic_write(output, directory_fd, snapshot)
            raise
        accounts["orgalpha"] = {key: [[None, excluded.get(key)]] for key in orgalpha_ids}
        _atomic_write(output, directory_fd, snapshot)
    finally:
        os.close(directory_fd)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--orgalpha-accounts", type=Path, default=CONFIG_DIR / "orgalpha-accounts.json")
    parser.add_argument("--orgbravo-accounts", type=Path, default=CONFIG_DIR / "orgbravo-accounts.json")
    parser.add_argument("--db", type=Path, default=STATE_DIR / "reports.sqlite3")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--roster-user", metavar="USER", help="run the SQLite read only as this account")
    parser.add_argument("--_read-orgbravo-db", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        if args._read_orgbravo_db is not None:
            _write_worker_output(args._read_orgbravo_db)
        else:
            _publish(args.orgalpha_accounts, args.orgbravo_accounts, args.db, args.output, args.roster_user)
    except (OSError, ValueError, sqlite3.Error, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"Account scope publish failed ({type(exc).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
