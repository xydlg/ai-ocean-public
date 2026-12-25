"""Validate a submitted reporting roster and preserve its original timestamp."""

import argparse
import fcntl
import json
import os
import re
import stat
import sys
import tempfile
import time
from datetime import date
from pathlib import Path


ROOT = Path("/var/lib/oceanengine-query")
MAX_BYTES = 4 * 1024 * 1024
MAX_ACCOUNTS = 1000
MAX_AGE_MS = 90_000
ACCOUNT_ID = re.compile(r"[1-9][0-9]{0,19}")


def _read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                info.st_uid != os.geteuid() or info.st_mode & 0o022 or
                not 0 < info.st_size <= MAX_BYTES):
            raise ValueError("Unsafe roster file")
        data = stream.read(info.st_size + 1)
        if len(data) != info.st_size or os.fstat(fd).st_mtime_ns != info.st_mtime_ns:
            raise ValueError("Roster changed during read")
        return data


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate field")
    return result


def _day(value):
    if value is None:
        return None
    if not isinstance(value, str) or len(value) != 10 or date.fromisoformat(value).isoformat() != value:
        raise ValueError("Invalid interval date")
    return value


def _validate_roster(tenant, accounts):
    if not isinstance(accounts, dict):
        raise ValueError("Invalid accounts")
    active = 0
    changes = {}
    for key, intervals in accounts.items():
        if not ACCOUNT_ID.fullmatch(key) or not isinstance(intervals, list) or not intervals:
            raise ValueError("Invalid account or intervals")
        previous_end = None
        for index, interval in enumerate(intervals):
            if not isinstance(interval, list) or len(interval) != 2:
                raise ValueError("Invalid interval")
            start, end = map(_day, interval)
            if tenant == "orgalpha" and (index or start is not None):
                raise ValueError("Invalid exclusion")
            if start is not None and end is not None and start >= end:
                raise ValueError("Empty interval")
            if index and (previous_end is None or start is None or start < previous_end):
                raise ValueError("Overlapping intervals")
            previous_end = end
            if start is None:
                active += 1
            else:
                changes[start] = changes.get(start, 0) + 1
            if end is not None:
                changes[end] = changes.get(end, 0) - 1

    # Historical IDs may exceed the limit, but each business day must fit it.
    if active > MAX_ACCOUNTS:
        raise ValueError("Baseline too large")
    for day in sorted(changes):
        active += changes[day]
        if active > MAX_ACCOUNTS:
            raise ValueError("Effective roster too large")


def _validate(data):
    snapshot = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_fields)
    if not isinstance(snapshot, dict) or snapshot.keys() != {"version", "generatedAtMs", "accounts"}:
        raise ValueError("Invalid snapshot")
    if type(snapshot["version"]) is not int or snapshot["version"] != 1:
        raise ValueError("Unsupported snapshot version")
    accounts = snapshot["accounts"]
    if not isinstance(accounts, dict) or accounts.keys() != {"orgalpha", "orgbravo"}:
        raise ValueError("Invalid tenants")
    for tenant, roster in accounts.items():
        _validate_roster(tenant, roster)
    generated = snapshot["generatedAtMs"]
    if type(generated) is not int or not 0 <= time.time_ns() // 1_000_000 - generated < MAX_AGE_MS:
        raise ValueError("Invalid snapshot time")
    return generated


def _replace(path, directory_fd, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".scope-", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), 0o640)
            os.fsync(stream.fileno())
            os.replace(temporary, path)
            os.fsync(directory_fd)
        finally:
            temporary.unlink(missing_ok=True)


def _publish(source, output):
    if source.resolve() == output.resolve():
        raise ValueError("Overlapping paths")
    fd = os.open(output.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        data = _read(source)
        generated = _validate(data)
        try:
            current = _read(output)
        except FileNotFoundError:
            current = None
        if current == data:
            return
        if current is not None:
            previous = json.loads(current.decode("utf-8"), object_pairs_hook=_unique_fields)
            if generated <= previous["generatedAtMs"]:
                raise ValueError("Roster rollback")
        _replace(output, fd, data)
    finally:
        os.close(fd)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=ROOT / "roster-inbox/accounts.json")
    parser.add_argument("--output", type=Path, default=ROOT / "scope/accounts.json")
    args = parser.parse_args(argv)
    try:
        _publish(args.input, args.output)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
        print(f"Report scope publication failed ({type(exc).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
