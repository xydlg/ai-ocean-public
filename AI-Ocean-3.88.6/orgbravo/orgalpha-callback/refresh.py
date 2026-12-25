"""Rotate the private grant records created by the Ocean Engine OAuth callback."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import time
from typing import NamedTuple, Optional


GRANT_NAME = re.compile(r"[0-9a-f]{64}\.json")
HOUR = 3_600_000
SIZE_LIMIT = 1024 * 1024
REQUEST_LIMIT = 12


class ProviderError(Exception):
    """An explicit business error from Ocean Engine."""


class RetryLater(Exception):
    """The request was not sent, or the platform explicitly asked for a retry."""


class Uncertain(Exception):
    """The platform may have consumed the refresh token."""


class Grant(NamedTuple):
    name: str
    due_at: int
    refresh_expires_at: Optional[int]


def configured_app_id():
    app_id = os.environ.get("OE_APP_ID", "")
    if not re.fullmatch(r"[1-9][0-9]{0,18}", app_id):
        raise ValueError("invalid OE_APP_ID")
    return app_id


def call_provider(secret, refresh_token):
    body = json.dumps({"app_id": int(configured_app_id()), "secret": secret, "refresh_token": refresh_token})
    with closing(http.client.HTTPSConnection("api.oceanengine.com", timeout=10)) as conn:
        try:
            conn.connect()
        except (OSError, http.client.HTTPException) as exc:
            raise RetryLater() from exc
        try:
            conn.request("POST", "/open_api/oauth2/refresh_token/", body,
                         {"Content-Type": "application/json", "Accept": "application/json"})
            response = conn.getresponse()
            if response.status == 429:
                raise RetryLater()
            raw = response.read(SIZE_LIMIT + 1)
            payload = json.loads(raw) if len(raw) <= SIZE_LIMIT else None
            code = payload.get("code") if isinstance(payload, dict) else None
            if type(code) is int and code != 0:
                raise ProviderError(code)
            if response.status != 200 or type(code) is not int or not isinstance(payload.get("data"), dict):
                raise Uncertain()
            return payload["data"]
        except (OSError, http.client.HTTPException, ValueError, RecursionError) as exc:
            raise Uncertain() from exc


def milliseconds():
    return time.time_ns() // 1_000_000


def private_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb", buffering=0) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise ValueError("unsafe record")
        if info.st_size > SIZE_LIMIT:
            raise ValueError("oversized record")
        data = f.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise ValueError("record changed while reading")
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("invalid record")
    return value


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace_json(path, value):
    fd, tmp = tempfile.mkstemp(prefix=".rotate-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            data = (payload + "\n").encode()
            if len(data) > SIZE_LIMIT:
                raise ValueError("oversized record")
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def write_json(path, value):
    replace_json(path, value)
    sync_dir(path.parent)


def fingerprint(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def token_present(value):
    return isinstance(value, str) and len(value) <= 4096 and bool(value.strip())


def positive_int(value):
    if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 16:
        value = int(value)
    return value if type(value) is int and value > 0 else None


def new_fields(data, issued, previous):
    tokens = ("access_token", "refresh_token")
    if not isinstance(data, dict) or not all(token_present(data.get(k)) for k in tokens):
        raise Uncertain()
    patch = {k: data[k] for k in tokens}
    rotated = any(patch[k] != previous.get(k) for k in tokens)
    extended = False
    expiry_changed = False
    for token, duration in (("access_token", "expires_in"), ("refresh_token", "refresh_token_expires_in")):
        key = token + "_expires_at"
        old = positive_int(previous.get(key))
        seconds = positive_int(data.get(duration))
        expiry = issued + seconds * 1000 if seconds else None
        if patch[token] == previous.get(token) and old and (expiry is None or abs(expiry - old) <= 2000):
            # Provider TTLs count down in whole seconds and can describe the existing generation.
            expiry = old
        patch[key] = expiry
        expiry_changed |= expiry != old
        extended |= bool(old and expiry and expiry > old)
    if rotated:
        outcome = "renewed"
    elif extended:
        outcome = "extended"
    else:
        outcome = "expiry_updated" if expiry_changed else "unchanged"
    checked = datetime.fromtimestamp(issued / 1000, timezone.utc).isoformat(timespec="milliseconds")
    patch.update(refresh_checked_at=checked, last_refresh_result=outcome)
    if rotated or extended:
        patch["refreshed_at"] = checked
    return patch


def eligible_at(record, now):
    if not token_present(record.get("access_token")):
        return now
    expiry = positive_int(record.get("access_token_expires_at"))
    checked = None
    if not expiry or record.get("last_refresh_result") == "unchanged":
        stamp = record.get("refresh_checked_at") or record.get("refreshed_at")
        if isinstance(stamp, str):
            try:
                checked = int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)
            except (ValueError, OverflowError, OSError):
                pass
    if expiry:
        due = expiry - 6 * HOUR
    else:
        # Keep an issued pair even if the provider omitted its TTL. Check again in six hours.
        due = checked + 6 * HOUR if checked else now
    refresh_expiry = positive_int(record.get("refresh_token_expires_at"))
    if refresh_expiry:
        due = min(due, refresh_expiry - 48 * HOUR)
    if record.get("last_refresh_result") == "unchanged" and checked:
        deadlines = [deadline for deadline in (expiry, refresh_expiry) if deadline]
        delay = HOUR if deadlines and min(deadlines) - checked > 2 * HOUR else HOUR // 4
        due = max(due, checked + delay)
    return due


def read_groups(directory, now, counts, app_id):
    groups = defaultdict(list)
    for name in sorted(os.listdir(directory)):
        if not GRANT_NAME.fullmatch(name):
            continue
        try:
            record = private_json(directory / name)
            if str(record.get("app_id")) != app_id:
                counts["other_app"] += 1
                continue
            token = record.get("refresh_token")
            if not token_present(token):
                raise ValueError("missing refresh token")
            expiry = positive_int(record.get("refresh_token_expires_at"))
            groups[fingerprint(token)].append(Grant(name, eligible_at(record, now), expiry))
        except (ValueError, OSError, RecursionError):
            counts["invalid"] += 1
    return groups


def validate_ready(entry):
    names, fields = entry.get("members"), entry.get("fields")
    if (not isinstance(names, list) or not names
            or any(not isinstance(n, str) or not GRANT_NAME.fullmatch(n) for n in names)):
        raise ValueError("invalid journal members")
    tokens = ("access_token", "refresh_token")
    deadlines = ("access_token_expires_at", "refresh_token_expires_at")
    allowed = {*tokens, *deadlines, "refresh_checked_at", "last_refresh_result", "refreshed_at"}
    if (not isinstance(fields, dict) or fields.keys() - allowed
            or not all(token_present(fields.get(k)) for k in tokens)
            or not all(k in fields and (fields[k] is None or positive_int(fields[k])) for k in deadlines)):
        raise ValueError("invalid journal fields")


def publish(directory, journal, entry, aliases, app_id):
    # Replaying a ready entry only replaces the exact generation that made the request.
    incomplete = False
    for name in sorted(set(entry["members"]).union(aliases)):
        path = directory / name
        try:
            try:
                current = private_json(path)
            except FileNotFoundError:
                continue
            token = current.get("refresh_token")
            if str(current.get("app_id")) == app_id and token_present(token) and fingerprint(token) == journal.stem:
                updated = current | entry["fields"]
                if updated != current:
                    replace_json(path, updated)
        except (ValueError, OSError, RecursionError):
            # Keep the saved pair for this alias while publishing it to healthy siblings.
            incomplete = True
    # The durable ready journal covers all renames, including those from an interrupted replay.
    sync_dir(directory)
    if incomplete:
        raise OSError("incomplete grant publication")
    journal.unlink()
    sync_dir(journal.parent)


def rotate(directory, journal, members, representative, prior, secret, exchange, clock, app_id, log_prefix):
    if shutil.disk_usage(directory).free < 8 * SIZE_LIMIT:
        return "storage_low"
    names = [member.name for member in members]
    previous = private_json(directory / representative.name)
    token = previous.get("refresh_token")
    if str(previous.get("app_id")) != app_id or not token_present(token) or fingerprint(token) != journal.stem:
        return "changed_elsewhere"
    expires_at = positive_int(previous.get("refresh_token_expires_at"))
    if expires_at and expires_at <= clock():
        return "expired"
    write_json(journal, {"state": "sending"})
    issued = clock()
    try:
        patch = new_fields(exchange(secret, token), issued, previous)
    except (RetryLater, ProviderError) as exc:
        code = exc.args[0] if isinstance(exc, ProviderError) else None
        if type(code) is int:
            print(f"{log_prefix} provider_code={code} grant={representative.name[:12]}", flush=True)
        if code is not None and code not in (40100, 40110, 50000):
            write_json(journal, {"state": "blocked", "code": code})
            return "rejected"
        attempt = min(5, prior.get("attempt", 0) + 1)
        delay = (15 * 60_000) * (2 ** (attempt - 1))
        write_json(journal, {"state": "retry", "attempt": attempt, "after": clock() + delay, "code": code})
        return "retry"
    except Uncertain:
        write_json(journal, {"state": "uncertain"})
        return "uncertain"
    # A crash after this fsync replays the saved pair without posting the old token again.
    ready = {"state": "ready", "members": names, "fields": patch}
    write_json(journal, ready)
    publish(directory, journal, ready, (), app_id)
    return patch["last_refresh_result"]


def recover(directory, now, app_id, counts):
    journal_dir = directory / ".renewal"
    if not journal_dir.exists():
        journal_dir.mkdir(mode=0o700)
        sync_dir(directory)
    mode = journal_dir.lstat().st_mode
    if not stat.S_ISDIR(mode) or mode & 0o077:
        raise ValueError("unsafe journal directory")

    pending = {}
    recovery_groups = None
    for name in sorted(os.listdir(journal_dir)):
        if not GRANT_NAME.fullmatch(name):
            continue
        path = journal_dir / name
        destination = None
        try:
            entry = private_json(path)
            state = entry.get("state")
            if state == "ready":
                validate_ready(entry)
                destination = fingerprint(entry["fields"]["refresh_token"])
                if recovery_groups is None:
                    recovery_groups = read_groups(directory, now, Counter(), app_id)
                aliases = (grant.name for grant in recovery_groups.get(path.stem, ()))
                publish(directory, path, entry, aliases, app_id)
                counts["recovered"] += 1
            elif state in ("sending", "uncertain", "blocked") or (
                    state == "retry" and type(entry.get("after")) is int
                    and type(entry.get("attempt")) is int and 1 <= entry["attempt"] <= 5):
                pending.setdefault(path.stem, entry)
            else:
                raise ValueError("invalid journal state")
        except (ValueError, OSError, RecursionError):
            # Keep the evidence and never replay this generation. Other grants can still renew.
            pending[path.stem] = {"state": "blocked"}
            if destination:
                pending[destination] = {"state": "blocked"}
            counts["invalid_journal"] += 1
    return journal_dir, pending


def check(directory, secret, force, exchange, clock, app_id, log_prefix):
    now, counts = clock(), Counter()
    journal_dir, pending = recover(directory, now, app_id, counts)
    groups = read_groups(directory, now, counts, app_id)
    if force:
        groups = {k: members for k, members in groups.items() if any(g.name == force for g in members)}
        if not groups:
            raise ValueError("specified grant not found")

    due = []
    for digest, members in groups.items():
        live = (g for g in members if not g.refresh_expires_at or g.refresh_expires_at > now)
        first = min(live, key=lambda g: g.due_at, default=None)
        prior = pending.get(digest, {})
        state = prior.get("state")
        if first is None:
            result = "expired"
        elif state in ("sending", "uncertain"):
            result = "uncertain"
        elif state == "blocked":
            result = "rejected"
        elif state == "retry" and prior["after"] > now:
            result = "backoff"
        elif not force and first.due_at > now:
            result = "fresh"
        else:
            due.append((first.due_at, digest, members, first, prior))
            continue
        counts[result] += 1
    for _, digest, members, first, prior in sorted(due, key=lambda item: item[0])[:REQUEST_LIMIT]:
        try:
            result = rotate(directory, journal_dir / (digest + ".json"), members, first, prior,
                            secret, exchange, clock, app_id, log_prefix)
        except (ValueError, OSError, RecursionError):
            # A sending/ready journal survives a failed write and guards the next run.
            result = "local_error"
        counts[result] += 1
    if len(due) > REQUEST_LIMIT:
        counts["deferred"] = len(due) - REQUEST_LIMIT
    print(log_prefix, " ".join(f"{k}={v}" for k, v in sorted(counts.items())) or "grants=0", flush=True)
    errors = ("invalid", "invalid_journal", "local_error", "expired", "rejected",
              "backoff", "retry", "uncertain", "storage_low")
    return int(any(counts[k] for k in errors))


def run(directory, secret, force=None, *, exchange=call_provider, clock=milliseconds, log_prefix="oceanengine_refresh"):
    app_id = configured_app_id()
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if os.fstat(fd).st_mode & 0o077:
            raise ValueError("unsafe state directory")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(log_prefix, "busy=1", flush=True)
            return 0
        return check(directory, secret, force, exchange, clock, app_id, log_prefix)
    finally:
        os.close(fd)


def main(argv=None, *, expected_app_id=None, expected_directory=None, log_prefix="oceanengine_refresh"):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", metavar="GRANT_FILE", help="rotate just this grant and its aliases now")
    args = parser.parse_args(argv)
    directory = Path(os.environ.get("STATE_DIRECTORY", ""))
    if (not os.environ.get("OE_APP_SECRET") or not directory.is_absolute()
            or (expected_app_id is not None and os.environ.get("OE_APP_ID") != expected_app_id)
            or (expected_directory is not None and os.environ.get("STATE_DIRECTORY") != str(expected_directory))
            or (args.force and not GRANT_NAME.fullmatch(args.force))):
        return log_prefix + " invalid_configuration"
    try:
        return run(directory, os.environ["OE_APP_SECRET"], args.force, log_prefix=log_prefix)
    except (ValueError, OSError, KeyError) as exc:
        # Provider responses, tokens and app secrets must never enter the service journal.
        return log_prefix + " local_error=" + type(exc).__name__


if __name__ == "__main__":
    sys.exit(main())
