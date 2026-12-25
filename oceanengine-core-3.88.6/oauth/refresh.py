"""Rotate the private grant records created by the Ocean Engine OAuth callback."""

from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
from applications import require_application


GRANT_NAME = re.compile(r"[0-9a-f]{64}\.json")
HOUR = 3_600_000
SIZE_LIMIT = 1024 * 1024
REQUEST_LIMIT = 12
SCOPE_FIELDS = ("advertiser_ids", "scope", "scopes")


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
    version: str


def configured_app_id():
    return require_application(os.environ.get("OE_TENANT"), os.environ.get("OE_APP_ID"))


def matches_application(record, app_id):
    if str(record.get("app_id")) != app_id:
        return False
    if "business" in record:
        if not isinstance(record["business"], str):
            return False
        try:
            require_application(record["business"], app_id)
        except ValueError:
            return False
    return not {"tenant", "gateway_token", "_app_id"}.intersection(record)


def unique_keys(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("duplicate JSON key")
    return result


def renewal_request(secret, refresh_token):
    return {"app_id": int(configured_app_id()), "secret": secret,
            "refresh_token": refresh_token, "grant_type": "refresh_token"}


def call_provider(secret, refresh_token):
    body = json.dumps(renewal_request(secret, refresh_token))
    with closing(http.client.HTTPSConnection("api.oceanengine.com", timeout=10)) as conn:
        try:
            conn.connect()
        except (OSError, http.client.HTTPException) as exc:
            raise RetryLater("connection") from exc
        try:
            conn.request("POST", "/open_api/oauth2/refresh_token/", body,
                         {"Content-Type": "application/json", "Accept": "application/json"})
            response = conn.getresponse()
            if response.status == 429:
                raise RetryLater("http_429")
            if response.status != 200:
                raise Uncertain()
            raw = response.read(SIZE_LIMIT + 1)
            payload = json.loads(raw, object_pairs_hook=unique_keys) if len(raw) <= SIZE_LIMIT else None
            code = payload.get("code") if isinstance(payload, dict) else None
            if type(code) is int and code != 0:
                message = payload.get("message")
                if code in (40103, 40107) and isinstance(message, str) and len(message) <= 128 and re.fullmatch(
                        r"(?:refresh[ _-]?token\s*(?:(?:is |has )?(?:expired|invalid(?: or incorrect)?)|(?:已(?:经)?)?过期|已失效|无效|不合法)"
                        r"|(?:invalid|expired) refresh[ _-]?token)(?:[，,。.!！ ]*(?:请重新授权|please reauthorize))?[。.!！ ]*",
                        message.strip(), re.IGNORECASE):
                    raise ProviderError(code, "refresh_invalid")
                raise ProviderError(code)
            if type(code) is not int or not isinstance(payload.get("data"), dict):
                raise Uncertain()
            return payload["data"]
        except (OSError, http.client.HTTPException, ValueError, RecursionError) as exc:
            raise Uncertain() from exc


def milliseconds():
    return time.time_ns() // 1_000_000


def private_directory(path):
    # Reject redirects in the state path. macOS exposes /private/{var,tmp}
    # through system-owned aliases used by tempfile.
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("invalid state path")
    for parent in path.parents:
        if sys.platform == "darwin" and str(parent) in ("/var", "/tmp"):
            continue
        info = parent.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.geteuid())
                or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX)):
            raise ValueError("unsafe parent directory")
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("unsafe state directory")


def private_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb", buffering=0) as f:
        info = os.fstat(f.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or info.st_uid != os.geteuid() or info.st_nlink != 1):
            raise ValueError("unsafe record")
        if info.st_size > SIZE_LIMIT:
            raise ValueError("oversized record")
        data = f.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise ValueError("record changed while reading")
    value = json.loads(data, object_pairs_hook=unique_keys)
    if not isinstance(value, dict):
        raise ValueError("invalid record")
    return value


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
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


def version(record):
    return fingerprint(json.dumps(record, sort_keys=True, allow_nan=False))


def token_present(value):
    return (isinstance(value, str) and 0 < len(value) <= 4096
            and value.isprintable() and not any(ch.isspace() for ch in value))


def positive_int(value):
    if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 16:
        value = int(value)
    return value if type(value) is int and value > 0 else None


def new_fields(data, issued, previous):
    tokens = ("access_token", "refresh_token")
    if not isinstance(data, dict) or not all(token_present(data.get(k)) for k in tokens):
        raise Uncertain()
    patch = {k: data[k] for k in tokens}
    patch.update({k: data[k] for k in SCOPE_FIELDS if k in data})
    rotated = any(patch[k] != previous.get(k) for k in tokens)
    extended = False
    expiry_changed = False
    for token, duration in (("access_token", "expires_in"), ("refresh_token", "refresh_token_expires_in")):
        key = token + "_expires_at"
        old = positive_int(previous.get(key))
        seconds = positive_int(data.get(duration))
        invalid_ttl = data.get(duration) is not None and not seconds
        expiry = issued if invalid_ttl else (issued + seconds * 1000 if seconds else None)
        if (not invalid_ttl and patch[token] == previous.get(token) and old
                and (expiry is None or abs(expiry - old) <= 2000)):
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
        due = expiry - 8 * HOUR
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
            if not matches_application(record, app_id):
                counts["other_app"] += 1
                continue
            token = record.get("refresh_token")
            if not token_present(token):
                raise ValueError("missing refresh token")
            expiry = positive_int(record.get("refresh_token_expires_at"))
            if record.get("refresh_token_expires_at") is not None and not expiry:
                raise ValueError("invalid refresh expiry")
            groups[fingerprint(token)].append(Grant(name, eligible_at(record, now), expiry, version(record)))
        except (ValueError, OSError, RecursionError):
            counts["invalid"] += 1
    return groups


def validate_ready(entry):
    names, fields = entry.get("members"), entry.get("fields")
    if (not isinstance(names, list) or not names
            or any(not isinstance(n, str) or not GRANT_NAME.fullmatch(n) for n in names)
            or len(set(names)) != len(names)):
        raise ValueError("invalid journal members")
    tokens = ("access_token", "refresh_token")
    deadlines = ("access_token_expires_at", "refresh_token_expires_at")
    allowed = {*tokens, *deadlines, *SCOPE_FIELDS, "refresh_checked_at", "last_refresh_result", "refreshed_at"}
    if (not isinstance(fields, dict) or fields.keys() - allowed
            or not all(token_present(fields.get(k)) for k in tokens)
            or not all(k in fields and (fields[k] is None or positive_int(fields[k])) for k in deadlines)
            or fields.get("last_refresh_result") not in ("renewed", "extended", "unchanged", "expiry_updated")):
        raise ValueError("invalid journal fields")
    checked_time(fields.get("refresh_checked_at"))
    if "refreshed_at" in fields:
        checked_time(fields["refreshed_at"])
    versions = entry.get("versions")
    if "versions" in entry and (
            "app_id" not in entry or not isinstance(versions, dict) or versions.keys() != set(names)
            or any(not isinstance(v, str) or not re.fullmatch("[0-9a-f]{64}", v)
                   for v in versions.values())):
        raise ValueError("invalid member versions")


def checked_time(value):
    if not isinstance(value, str):
        raise ValueError("invalid timestamp")
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("missing timezone")
    return stamp


def retired(folder, digest):
    try:
        info = (folder / ("spent-" + digest)).lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(info.st_mode) or info.st_size or info.st_mode & 0o077
            or info.st_uid != os.geteuid() or info.st_nlink != 1):
        raise ValueError("unsafe spent marker")
    return True


def retire(journal):
    # Keep only a zero-byte marker. An old callback may finish publishing
    # after our final alias scan, even when the new generation is durable.
    marker = journal.parent / ("spent-" + journal.stem)
    if not retired(journal.parent, journal.stem):
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    sync_dir(journal.parent)


def publish(directory, journal, entry, app_id):
    # Discover aliases added while the provider was answering. A damaged file
    # might be one of them, so keep the durable result until every copy is safe.
    issues = Counter()
    groups = read_groups(directory, 0, issues, app_id)
    if issues["invalid"]:
        raise ValueError("unreadable grant during publication")
    names = set(entry["members"])
    names.update(g.name for g in groups.get(journal.stem, ()))
    fields = entry["fields"]
    destination = fingerprint(fields["refresh_token"])
    if retired(journal.parent, destination):
        raise ValueError("retired destination")
    source_retired = retired(journal.parent, journal.stem)
    versions = entry.get("versions", {})
    # Check all original members before copying secrets to any new aliases.
    # A legacy journal has no app_id or versions, so its members are essential.
    updates = []
    observed = {}
    for name in sorted(names):
        path = directory / name
        current = private_json(path)
        if not matches_application(current, app_id):
            raise ValueError("journal member belongs to another app")
        observed[name] = version(current)
        if all(k in current and current[k] == v for k, v in fields.items()):
            continue  # Published before an interruption.
        if source_retired and name in entry["members"]:
            raise ValueError("retired generation restored")
        token = current.get("refresh_token")
        if (not token_present(token) or fingerprint(token) != journal.stem
                or (name in versions and versions[name] != observed[name])):
            raise ValueError("journal member changed")
        stamp = current.get("refresh_checked_at") or current.get("refreshed_at")
        if name not in versions and stamp and checked_time(stamp) >= checked_time(fields["refresh_checked_at"]):
            raise ValueError("ambiguous legacy generation")
        updates.append((path, observed[name]))
    if names != set(entry["members"]):
        # If an alias write fails and that file then disappears, recovery must
        # still know it was awaiting publication.
        write_json(journal, entry | dict(app_id=app_id, members=sorted(names), versions=observed))
    incomplete = False
    for path, expected in updates:
        try:
            current = private_json(path)
            if version(current) != expected:
                raise ValueError("journal member changed")
            updated = current | fields
            if fields["last_refresh_result"] == "renewed":
                # Commit the observed credential change atomically with its pair.
                # The existing ready journal supplies this timestamp during replay.
                updated["last_rotated_at"] = fields["refresh_checked_at"]
            elif ("last_rotated_at" not in current and current.get("last_refresh_result") == "renewed"
                  and current.get("refresh_checked_at") and current["refresh_checked_at"] == current.get("refreshed_at")):
                updated["last_rotated_at"] = current["refresh_checked_at"]
            replace_json(path, updated)
        except (ValueError, OSError, RecursionError):
            # Keep the saved pair for this alias while publishing it to healthy siblings.
            incomplete = True
    sync_dir(directory)
    if incomplete:
        raise OSError("incomplete grant publication")
    if destination != journal.stem:
        retire(journal)
    journal.unlink()
    sync_dir(journal.parent)


def rotate(directory, journal, members, representative, prior, secret, exchange, clock, app_id,
           log_prefix, claimed):
    space = os.statvfs(directory)
    if shutil.disk_usage(directory).free < 8 * SIZE_LIMIT or (space.f_files and space.f_favail < 8):
        return "storage_low"
    versions = {member.name: member.version for member in members}
    # Reserve space for member names, version hashes and escaped token text
    # before a single-use token can be consumed.
    if len(versions) * 220 + 65536 > SIZE_LIMIT:
        return "storage_low"
    previous = private_json(directory / representative.name)
    token = previous.get("refresh_token")
    if (not matches_application(previous, app_id) or not token_present(token)
            or fingerprint(token) != journal.stem or version(previous) != representative.version):
        return "changed_elsewhere"
    expires_at = positive_int(previous.get("refresh_token_expires_at"))
    if expires_at and expires_at <= clock():
        return "expired"
    write_json(journal, {"app_id": app_id, "state": "sending"})
    issued = clock()
    try:
        data = exchange(secret, token)
        if isinstance(data, dict) and "app_id" in data and str(data["app_id"]) != app_id:
            raise Uncertain()
        patch = new_fields(data, issued, previous)
    except (RetryLater, ProviderError) as exc:
        code = exc.args[0] if isinstance(exc, ProviderError) and exc.args else None
        if type(code) is int:
            print(f"{log_prefix} provider_code={code} grant={representative.name[:12]}", flush=True)
        if isinstance(exc, ProviderError) and (type(code) is not int or code == 50000):
            write_json(journal, {"app_id": app_id, "state": "uncertain"})
            return "uncertain"
        if code is not None and code != 40100:
            blocked = {"app_id": app_id, "state": "blocked", "code": code}
            if code in (40103, 40107) and exc.args[1:] == ("refresh_invalid",):
                blocked["reason"] = "refresh_invalid"
            write_json(journal, blocked)
            return "rejected"
        attempt = min(5, prior.get("attempt", 0) + 1)
        delay = (15 * 60_000) * (2 ** (attempt - 1))
        retry = {"app_id": app_id, "state": "retry", "attempt": attempt, "after": clock() + delay, "code": code}
        if isinstance(exc, RetryLater) and exc.args in (("http_429",), ("connection",)):
            retry["reason"] = exc.args[0]
        write_json(journal, retry)
        return "retry"
    except Uncertain:
        write_json(journal, {"app_id": app_id, "state": "uncertain"})
        return "uncertain"
    # A crash after this fsync replays the saved pair without posting the old token again.
    ready = {"state": "ready", "app_id": app_id, "members": list(versions),
             "versions": versions, "fields": patch}
    write_json(journal, ready)
    destination = fingerprint(patch["refresh_token"])
    if destination != journal.stem and destination in claimed:
        raise ValueError("destination has another journal")
    claimed.update((journal.stem, destination))
    publish(directory, journal, ready, app_id)
    return patch["last_refresh_result"]


def recover(directory, app_id, counts, target=None, target_names=(), *, strict=False):
    journal_dir = directory / ".renewal"
    if not journal_dir.exists():
        journal_dir.mkdir(mode=0o700)
        sync_dir(directory)
    private_directory(journal_dir)

    # Index both ends before writing. Never choose a winner by filename when
    # two interrupted exchanges claim the same generation.
    pending = {}
    ready = []
    claims = Counter()
    for name in sorted(os.listdir(journal_dir)):
        if not GRANT_NAME.fullmatch(name):
            continue
        path = journal_dir / name
        digests = {path.stem}
        try:
            entry = private_json(path)
            state = entry.get("state")
            if state == "ready":
                validate_ready(entry)
                digests.add(fingerprint(entry["fields"]["refresh_token"]))
            if str(entry.get("app_id", app_id)) != app_id:
                raise ValueError("foreign journal")
            if state == "ready":
                ready.append((path, entry, digests))
            elif state in ("sending", "uncertain", "blocked"):
                pending[path.stem] = entry
            elif (state == "retry" and type(entry.get("after")) is int and entry["after"] > 0
                  and type(entry.get("attempt")) is int and 1 <= entry["attempt"] <= 5
                  and "code" in entry and (entry["code"] is None or type(entry["code"]) is int)):
                # Older versions retried some ambiguous business failures.
                pending[path.stem] = entry if entry["code"] in (None, 40100) else {"state": "uncertain"}
            else:
                raise ValueError("invalid journal state")
        except (ValueError, OSError, RecursionError):
            for digest in digests:
                pending[digest] = {"state": "blocked"}
            counts["invalid_journal"] += 1
        claims.update(digests)

    if strict and counts["invalid_journal"]:
        return journal_dir, pending, set(claims)
    for path, entry, digests in ready:
        if target is not None and target not in digests:
            if not set(entry["members"]).isdisjoint(target_names):
                counts["invalid_journal"] += 1
            continue
        try:
            if any(claims[digest] > 1 for digest in digests):
                raise ValueError("conflicting journals")
            publish(directory, path, entry, app_id)
            state = "recovered"
        except (ValueError, OSError, RecursionError):
            state = "blocked"
            counts["invalid_journal"] += 1
        for digest in digests:
            pending[digest] = {"state": state}
    return journal_dir, pending, set(claims)


def target_digest(groups, name):
    for digest, members in groups.items():
        if any(g.name == name for g in members):
            return digest
    raise ValueError("specified grant not found")


def check(directory, secret, force, exchange, clock, app_id, log_prefix, *, selected, allow_rotation):
    """The caller must hold the state directory's exclusive flock throughout."""
    private_directory(directory)
    if app_id != configured_app_id() or not token_present(secret):
        raise ValueError("invalid app configuration")
    for name in (selected, force):
        if name is not None and (not isinstance(name, str) or not GRANT_NAME.fullmatch(name)):
            raise ValueError("invalid grant name")
    if selected is not None and force is not None and selected != force:
        raise ValueError("force must match selected grant")

    now, counts = clock(), Counter()
    name = selected or force
    target = None
    target_names = set()
    if name:
        issues = Counter()
        groups = read_groups(directory, now, issues, app_id)
        if selected and issues:
            print(log_prefix, "unsafe_grants=1", flush=True)
            return 1
        target = target_digest(groups, name)
        target_names = {g.name for g in groups[target]}
    journal_dir, pending, claimed = recover(directory, app_id, counts, target, target_names,
                                            strict=selected is not None)
    groups = read_groups(directory, now, counts, app_id)
    if selected and (counts["invalid_journal"] or counts["invalid"] or counts["other_app"]):
        print(log_prefix, "unsafe_state=1", flush=True)
        return 1
    if name:
        digest = target_digest(groups, name)
        if digest != target and pending.get(digest, {}).get("state") != "recovered":
            raise ValueError("specified grant changed")
        groups = {digest: groups[digest]}

    due = []
    for digest, members in groups.items():
        live = (g for g in members if not g.refresh_expires_at or g.refresh_expires_at > now)
        first = min(live, key=lambda g: g.due_at, default=None)
        prior = pending.get(digest, {})
        state = prior.get("state")
        if retired(journal_dir, digest):
            result = "retired"
        elif state == "recovered":
            result = "recovered"
        elif first is None:
            result = "expired"
        elif state in ("sending", "uncertain"):
            result = "uncertain"
        elif state == "blocked":
            result = "rejected"
        elif state == "retry" and prior["after"] > now:
            result = "backoff"
        elif not allow_rotation:
            result = "verification_required"
        elif not force and first.due_at > now:
            result = "fresh"
        else:
            due.append((first.due_at, digest, members, first, prior))
            continue
        counts[result] += 1
    for _, digest, members, first, prior in sorted(due, key=lambda item: item[0])[:REQUEST_LIMIT]:
        try:
            result = rotate(directory, journal_dir / (digest + ".json"), members, first, prior,
                            secret, exchange, clock, app_id, log_prefix, claimed)
        except (ValueError, OSError, RecursionError):
            # A sending/ready journal survives a failed write and guards the next run.
            result = "local_error"
        counts[result] += 1
    if len(due) > REQUEST_LIMIT:
        counts["deferred"] = len(due) - REQUEST_LIMIT
    print(log_prefix, " ".join(f"{k}={v}" for k, v in sorted(counts.items())) or "grants=0", flush=True)
    errors = ("invalid", "invalid_journal", "local_error", "expired", "rejected",
              "backoff", "retry", "uncertain", "storage_low", "changed_elsewhere", "other_app", "retired")
    return int(any(counts[k] for k in errors))


if __name__ == "__main__":
    sys.exit("Use core.py with an explicit tenant and selected grant.")
