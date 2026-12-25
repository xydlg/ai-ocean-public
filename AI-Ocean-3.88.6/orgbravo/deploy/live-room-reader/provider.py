"""Read official live room records and authorized Douyin accounts for the collector."""

from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import http.client
import json
import os
import pwd
import re
import signal
import socket
import ssl
import struct
import sys
import time
import unicodedata
from urllib.parse import urlencode


APP_IDS = {"orgalpha": "9000000000000101", "orgbravo": "9000000000000199"}
DELIVERY_SOCKETS = {company: f"/run/oe-delivery-{company}.sock" for company in APP_IDS}
LIVE_SOCKETS = {company: f"/run/ai-ocean-live-room-{company}.sock" for company in APP_IDS}
COLLECTOR_USER = "ai-ocean-collector"
API_HOST = "api.oceanengine.com"
CA_FILE = "/etc/ssl/certs/ca-certificates.crt"
AUTH_PATH = "/open_api/2/tools/aweme_auth_list/"
ROOM_PATH = "/open_api/v3.0/report/live_room/analysis/get/"
ACCOUNT_ID = re.compile(r"[1-9][0-9]{0,19}")
TOKEN = re.compile(r"[!-~]{10,1024}")
BEIJING = timezone(timedelta(hours=8))
TIME_FORMAT = "%Y-%m-%d %H:%M:%S"
EARLIEST_MS = 946_684_800_000  # January 1, 2000 UTC, also used by the collector.
ROOM_STATES = {"PREPARING", "LIVING", "PAUSE", "END"}
LOOKBACK_DAYS = 2
PAGE_SIZE = 50
MAX_PAGES = 8
MAX_CALLS = 24
MAX_HANDLES = 16
MAX_ROOMS = 350
DIRECTORY_OPERATION = "aweme-directory"
TODAY_OPERATION = "today-live-rooms"
REPORT_HANDLE_BATCH = 10
REPORT_NICK_SUFFIX = re.compile(r"[(（]\s*ID\s*[:：]\s*([^()（）]+?)\s*[)）]\Z", re.IGNORECASE)
RATE_LIMIT_CODES = {40100, 40110, 40130}
MAX_NICKNAME_LENGTH = 128
MAX_REQUEST_BYTES = 256
MAX_REPLY_BYTES = 128 * 1024
MAX_DIRECTORY_REPLY_BYTES = 1024 * 1024
MAX_GRANT_BYTES = 16_384
MAX_PAGE_BYTES = 1024 * 1024
REQUEST_TIMEOUT = 2
CAPTURE_TIMEOUT = 12
REPLY_TIMEOUT = 1
BROKER_TIMEOUT = 2
API_TIMEOUT = 4


class Unavailable(Exception):
    pass


class ReportParameterError(Unavailable):
    pass


class RateLimited(Unavailable):
    def __init__(self, retry_after=None):
        seconds = int(retry_after) if isinstance(retry_after, str) and re.fullmatch(r"[0-9]{1,9}", retry_after) else 15
        self.retry_after_ms = max(1, min(seconds, 60)) * 1000


def require(condition):
    if not condition:
        raise Unavailable


def milliseconds():
    return time.time_ns() // 1_000_000


@contextmanager
def wall_timeout(seconds):
    # Each socket unit starts a single-threaded process. Bound DNS, TLS,
    # slow-drip reads and processing by elapsed time as well as socket timeout.
    def expired(_signum, _frame):
        raise Unavailable

    previous = signal.signal(signal.SIGALRM, expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, seconds)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def bounded_integer(value):
    require(len(value) <= 64)
    return int(value)


def reject_constant(_value):
    raise Unavailable


def json_object(raw):
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys,
                       parse_int=bounded_integer, parse_constant=reject_constant)
    require(isinstance(value, dict))
    return value


def encode(value, *, ensure_ascii=True):
    return json.dumps(value, separators=(",", ":"), allow_nan=False, ensure_ascii=ensure_ascii).encode("utf-8")


def numeric_id(value):
    if type(value) is int:
        value = str(value)
    require(isinstance(value, str) and ACCOUNT_ID.fullmatch(value))
    return value


def valid_handle(value):
    return isinstance(value, str) and 0 < len(value) <= 128 and all(
        not char.isspace() and not unicodedata.category(char).startswith("C") for char in value)


def read_request(connection):
    raw = bytearray()
    while not raw.endswith(b"\n") and len(raw) <= MAX_REQUEST_BYTES:
        block = connection.recv(MAX_REQUEST_BYTES + 1 - len(raw))
        require(block)
        raw.extend(block)
    require(len(raw) <= MAX_REQUEST_BYTES and raw.endswith(b"\n") and raw.count(b"\n") == 1)
    request = json_object(raw)
    operation, account_id = request.get("operation"), request.get("accountId")
    require(isinstance(account_id, str) and (request.keys() == {"accountId"}
            or (request.keys() == {"operation", "accountId"} and operation in (DIRECTORY_OPERATION, TODAY_OPERATION))))
    return operation, numeric_id(account_id)


def read_grant(company, now):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(BROKER_TIMEOUT)
        connection.connect(DELIVERY_SOCKETS[company])
        raw = bytearray()
        while len(raw) <= MAX_GRANT_BYTES:
            block = connection.recv(MAX_GRANT_BYTES + 1 - len(raw))
            if not block:
                break
            raw.extend(block)
    require(0 < len(raw) <= MAX_GRANT_BYTES)
    grant = json_object(raw)
    require(grant.keys() == {"app_id", "access_token", "access_token_expires_at"})
    token, expiry = grant["access_token"], grant["access_token_expires_at"]
    require(numeric_id(grant["app_id"]) == APP_IDS[company] and type(expiry) is int and expiry > now()
            and isinstance(token, str) and TOKEN.fullmatch(token))
    return token


class OfficialApi:
    def __init__(self, token):
        self.token = token
        self.calls = 0
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cafile=CA_FILE)
        self.connection = http.client.HTTPSConnection(API_HOST, 443, timeout=API_TIMEOUT, context=context)

    def close(self):
        self.connection.close()

    def get(self, path, params):
        require(path in (AUTH_PATH, ROOM_PATH) and self.calls < MAX_CALLS)
        self.calls += 1
        target = path + "?" + urlencode(params)
        # HTTPSConnection connects straight to the configured hostname. Its
        # request method follows no Location headers and uses no proxy settings.
        self.connection.request("GET", target, headers={"Access-Token": self.token,
                                "Accept": "application/json", "Accept-Encoding": "identity"})
        with self.connection.getresponse() as response:
            retry_after = response.getheader("Retry-After")
            if response.status == 429:
                raise RateLimited(retry_after)
            require(response.status == 200 and response.getheader("Content-Encoding") in (None, "identity"))
            length = response.getheader("Content-Length")
            if length is not None:
                require(re.fullmatch(r"[0-9]{1,10}", length) and int(length) <= MAX_PAGE_BYTES)
            raw = response.read(MAX_PAGE_BYTES + 1)
            require(0 < len(raw) <= MAX_PAGE_BYTES and (length is None or len(raw) == int(length)))
        payload = json_object(raw)
        code = payload.get("code")
        require(type(code) is int)
        if code in RATE_LIMIT_CODES:
            raise RateLimited(retry_after)
        if path == ROOM_PATH and code == 40000:
            raise ReportParameterError
        require(code == 0 and isinstance(payload.get("data"), dict))
        return payload["data"]


def verify_account_echo(record, account_id):
    if "advertiser_id" in record:
        require(numeric_id(record["advertiser_id"]) == account_id)


def paginated_rows(api, path, account_id, filtering, *, max_pages, **parameters):
    previous_pagination = None
    seen_pages = set()
    for page in range(1, max_pages + 1):
        data = api.get(path, {"advertiser_id": account_id, "filtering": encode(filtering).decode("ascii"),
                             "page": page, "page_size": PAGE_SIZE, **parameters})
        verify_account_echo(data, account_id)
        metadata = data.get("page_info")
        require(isinstance(metadata, dict))
        rows = data.get("list")
        actual_page, page_size, total, page_count = (
            metadata.get(key) for key in ("page", "page_size", "total_number", "total_page"))
        require(all(type(value) is int for value in (actual_page, page_size, page_count)))
        require(actual_page == page and page_size == PAGE_SIZE and 0 <= page_count <= max_pages)
        require(isinstance(rows, list))
        pagination = (page_count, total)
        require(previous_pagination is None or pagination == previous_pagination)
        previous_pagination = pagination
        if path == ROOM_PATH and total is None:
            # The v3 room report can supply total_page without total_number.
            # Only an explicit empty first page with zero pages proves no rows.
            if page_count == 0:
                require(page == 1 and not rows)
            elif page < page_count:
                require(len(rows) == PAGE_SIZE)
            else:
                require(page == page_count and 0 < len(rows) <= PAGE_SIZE)
        else:
            require(type(total) is int and 0 <= total <= max_pages * PAGE_SIZE)
            expected_pages = (total + PAGE_SIZE - 1) // PAGE_SIZE
            require((total == 0 and page_count in (0, 1)) or page_count == expected_pages)
            require(len(rows) == min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE))
        fingerprints = []
        for row in rows:
            require(isinstance(row, dict))
            verify_account_echo(row, account_id)
            # Repeat pages cannot establish completeness, even if the
            # advertised counts and page numbers match.
            canonical = json.dumps(row, sort_keys=True, separators=(",", ":"), allow_nan=False)
            fingerprints.append(hashlib.sha256(canonical.encode("ascii")).digest())
        fingerprint = tuple(sorted(fingerprints))
        require(fingerprint not in seen_pages)
        seen_pages.add(fingerprint)
        yield from rows
        if page >= page_count:
            return
    raise Unavailable


def authorization_rows(api, account_id, max_pages):
    for row in paginated_rows(api, AUTH_PATH, account_id, {"auth_status": ["AUTHRIZED"]}, max_pages=max_pages):
        handle = row.get("aweme_id")
        require(row.get("auth_status") == "AUTHRIZED" and valid_handle(handle))
        yield handle, row


def authorized_handles(api, account_id):
    handles = set()
    for handle, _ in authorization_rows(api, account_id, MAX_PAGES):
        handles.add(handle)
        require(len(handles) <= MAX_HANDLES)
    return sorted(handles)


def directory_identities(api, account_id, token):
    names_by_handle = {}
    for handle, row in authorization_rows(api, account_id, MAX_CALLS):
        require(token not in handle)
        names = names_by_handle.setdefault(handle, set())
        raw_name = row.get("aweme_name")
        if not isinstance(raw_name, str):
            continue
        name = raw_name.strip()
        if (0 < len(name) <= MAX_NICKNAME_LENGTH and not any(
                unicodedata.category(char).startswith("C") for char in name)):
            require(token not in name)
            names.add(name)
    return [{"handle": handle, "nickname": next(iter(names)) if len(names) == 1 else None}
            for handle, names in sorted(names_by_handle.items())]


def parse_time(value):
    require(isinstance(value, str) and len(value) == 19)
    parsed = datetime.strptime(value, TIME_FORMAT).replace(tzinfo=BEIJING)
    require(parsed.strftime(TIME_FORMAT) == value)
    timestamp = int(parsed.timestamp()) * 1000
    require(timestamp >= EARLIEST_MS)
    return timestamp


def query_day(at):
    return datetime.fromtimestamp(at / 1000, BEIJING).date()


def parse_room(row, handle, end_time, *, today_since=None):
    state = row.get("room_status")
    require(isinstance(state, str) and state in ROOM_STATES)
    reported_start = row.get("room_create_time")
    started_at = None if today_since is not None and reported_start in (None, "", "-") else parse_time(reported_start)
    ended_at = None
    reported_end = row.get("room_finish_time")
    # The live report can use the query boundary as a room's finish time.
    missing_end = (None, "", end_time) if today_since is None else (None, "", "-", end_time)
    if state == "END" and reported_end not in missing_end:
        ended_at = parse_time(reported_end)
        require(started_at is None or ended_at > started_at)
    if today_since is not None and ((ended_at is not None and ended_at <= today_since) or
            (state == "PREPARING" and started_at is not None and started_at < today_since)):
        return None
    return {"handle": handle, "anchorId": numeric_id(row.get("anchor_id")),
            "roomId": numeric_id(row.get("room_id")), "state": state, "startedAt": started_at, "endedAt": ended_at}


def read_rooms(api, account_id, handles, day):
    time_range = {"start_time": f"{day - timedelta(days=LOOKBACK_DAYS)} 00:00:00",
                  "end_time": f"{day} 23:59:59"}
    identities, owners, rooms = [], {}, {}
    for handle in handles:
        anchor_id = None
        for row in paginated_rows(api, ROOM_PATH, account_id, {"aweme_ids": [handle]}, max_pages=MAX_PAGES, **time_range):
            room = parse_room(row, handle, time_range["end_time"])
            reported_anchor, room_id = room["anchorId"], room["roomId"]
            # The official report has no exact handle field. Use the singleton
            # filter, and reject evidence of a filter bleed or conflicting row.
            require(anchor_id in (None, reported_anchor) and owners.setdefault(reported_anchor, handle) == handle)
            anchor_id = reported_anchor
            require(rooms.setdefault(room_id, room) == room and len(rooms) <= MAX_ROOMS)
        identities.append({"handle": handle, "anchorId": anchor_id})
    ordered = sorted(rooms.values(), key=lambda room: (room["startedAt"], room["roomId"]))
    return identities, ordered


def report_nickname(value, handles, token):
    if not isinstance(value, str):
        return None, None
    require(token not in value)
    name = value.strip()
    if len(name) > 2 * MAX_NICKNAME_LENGTH + 32:
        return None, None
    suffix = REPORT_NICK_SUFFIX.search(name)
    handle = None
    if suffix:
        candidate = suffix.group(1).strip()
        if candidate in handles:
            handle = candidate
        name = name[:suffix.start()].rstrip()
    if not 0 < len(name) <= MAX_NICKNAME_LENGTH or any(unicodedata.category(char).startswith("C") for char in name):
        name = None
    return handle, name


def today_handles(authorizations):
    handles = set()
    for index, (handle, _) in enumerate(authorizations):
        handles.add(handle)
        # 每个剩余请求至多覆盖一批抖音号，分页和拆批只会增加请求数。
        auth_pages = index // PAGE_SIZE + 1
        require(len(handles) <= (MAX_CALLS - auth_pages) * REPORT_HANDLE_BATCH)
    return sorted(handles)


def today_report_batch(api, account_id, handles, time_range, midnight, token):
    selected = set(handles)
    try:
        results = []
        for raw in paginated_rows(api, ROOM_PATH, account_id, {"aweme_ids": handles}, max_pages=MAX_CALLS, **time_range):
            room = parse_room(raw, None, time_range["end_time"], today_since=midnight)
            if room is not None:
                handle, nickname = report_nickname(raw.get("anchor_nick"), selected, token)
                results.append((room, handle, nickname))
        return results
    except ReportParameterError:
        if len(handles) == 1:
            raise
        # A rejected group proves no coverage. Re-read both halves from page one.
        split = (len(handles) + 1) // 2
        return (today_report_batch(api, account_id, handles[:split], time_range, midnight, token)
                + today_report_batch(api, account_id, handles[split:], time_range, midnight, token))


def read_today_rooms(api, account_id, handles, day, token):
    midnight = parse_time(f"{day} 00:00:00")
    time_range = {"start_time": f"{day - timedelta(days=LOOKBACK_DAYS)} 00:00:00",
                  "end_time": f"{day} 23:59:59"}
    rooms = {}
    names = defaultdict(set)
    anchors_by_handle, handles_by_anchor, handles_by_room = defaultdict(set), defaultdict(set), defaultdict(set)
    for start in range(0, len(handles), REPORT_HANDLE_BATCH):
        group = handles[start:start + REPORT_HANDLE_BATCH]
        for room, handle, nickname in today_report_batch(api, account_id, group, time_range, midnight, token):
            room_id, anchor_id = room["roomId"], room["anchorId"]
            previous = rooms.setdefault(room_id, room)
            require(len(rooms) <= MAX_ROOMS and previous["anchorId"] == anchor_id
                    and previous["state"] == room["state"])
            if room["startedAt"] is not None:
                require(previous["startedAt"] in (None, room["startedAt"]))
                previous["startedAt"] = room["startedAt"]
            if room["endedAt"] is not None:
                require(previous["endedAt"] in (None, room["endedAt"]))
                previous["endedAt"] = room["endedAt"]
            require(previous["startedAt"] is None or previous["endedAt"] is None or previous["startedAt"] < previous["endedAt"])
            if nickname is not None:
                names[anchor_id].add(nickname)
            if handle is not None:
                anchors_by_handle[handle].add(anchor_id)
                handles_by_anchor[anchor_id].add(handle)
                handles_by_room[room_id].add(handle)
    links = {}
    for handle, anchors in anchors_by_handle.items():
        if len(anchors) == 1:
            (anchor_id,) = anchors
            if len(handles_by_anchor[anchor_id]) == 1:
                links[handle] = anchor_id
    visible = []
    for room_id, room in rooms.items():
        if room["startedAt"] is None and room["state"] not in ("LIVING", "PAUSE") and room["endedAt"] is None:
            continue
        candidates = handles_by_room.get(room_id, ())
        room["handle"] = next((handle for handle in candidates if links.get(handle) == room["anchorId"]), None)
        visible.append(room)
    identities = [{"handle": handle, "anchorId": links.get(handle)} for handle in handles]
    visible_anchors = {room["anchorId"] for room in visible}
    nicknames = [{"anchorId": anchor_id, "nickname": next(iter(values))} for anchor_id, values in sorted(names.items())
                 if anchor_id in visible_anchors and len(values) == 1]
    return identities, sorted(visible, key=lambda room: (room["startedAt"] or room["endedAt"] or 0, room["roomId"])), nicknames


def snapshot(company, account_id, observed_at, *, status="unknown", identities=(), rooms=()):
    return {"version": 1, "company": company, "accountId": account_id, "observedAt": observed_at,
            "status": status, "identities": list(identities), "rooms": list(rooms)}


READ_ERRORS = (Unavailable, OSError, http.client.HTTPException, ValueError, RecursionError)


def directory(company, account_id, observed_at, *, status="unknown", identities=()):
    return {"version": 1, "company": company, "accountId": account_id, "observedAt": observed_at,
            "status": status, "identities": list(identities)}


def capture_directory(company, account_id, *, now=milliseconds, read_projected_grant=read_grant,
                      api_factory=OfficialApi):
    try:
        with wall_timeout(CAPTURE_TIMEOUT):
            token = read_projected_grant(company, now)
            with closing(api_factory(token)) as api:
                identities = directory_identities(api, account_id, token)
            require(read_projected_grant(company, now) == token)
            result = directory(company, account_id, now(), status="ok", identities=identities)
            encoded = encode(result, ensure_ascii=False)
            require(len(encoded) + 1 <= MAX_DIRECTORY_REPLY_BYTES and token.encode("ascii") not in encoded)
            return result
    except READ_ERRORS:
        return directory(company, account_id, now())


def capture(company, account_id, *, now=milliseconds, read_projected_grant=read_grant, api_factory=OfficialApi):
    try:
        with wall_timeout(CAPTURE_TIMEOUT):
            day = query_day(now())
            token = read_projected_grant(company, now)
            with closing(api_factory(token)) as api:
                handles = authorized_handles(api, account_id)
                require(all(token not in handle for handle in handles))
                identities, rooms = read_rooms(api, account_id, handles, day)
            # Recheck that this connection used the current projected grant.
            require(read_projected_grant(company, now) == token)
            observed_at = now()
            require(query_day(observed_at) == day and all(
                room["startedAt"] <= observed_at and (room["endedAt"] is None or room["endedAt"] <= observed_at)
                for room in rooms))
            result = snapshot(company, account_id, observed_at, status="ok", identities=identities, rooms=rooms)
            encoded = encode(result)
            require(len(encoded) + 1 <= MAX_REPLY_BYTES and token.encode("ascii") not in encoded)
            return result
    except READ_ERRORS:
        return snapshot(company, account_id, now())


def capture_today(company, account_id, *, now=milliseconds, read_projected_grant=read_grant, api_factory=OfficialApi):
    retry = {}
    try:
        with wall_timeout(CAPTURE_TIMEOUT):
            day = query_day(now())
            token = read_projected_grant(company, now)
            with closing(api_factory(token)) as api:
                handles = today_handles(authorization_rows(api, account_id, MAX_CALLS))
                require(all(token not in handle for handle in handles))
                identities, rooms, names = read_today_rooms(api, account_id, handles, day, token)
            require(read_projected_grant(company, now) == token)
            observed_at = now()
            require(query_day(observed_at) == day and all(
                (room["startedAt"] is None or room["startedAt"] <= observed_at)
                and (room["endedAt"] is None or room["endedAt"] <= observed_at)
                for room in rooms))
            result = {"snapshot": snapshot(company, account_id, observed_at, status="ok", identities=identities, rooms=rooms),
                      "names": names}
            encoded = encode(result, ensure_ascii=False)
            require(len(encoded) + 1 <= MAX_DIRECTORY_REPLY_BYTES and token.encode("ascii") not in encoded)
            return result
    except RateLimited as error:
        retry["retryAfterMs"] = error.retry_after_ms
    except READ_ERRORS:
        pass
    return {"snapshot": snapshot(company, account_id, now()), "names": [], **retry}


def verify_peer(connection, company, collector_uid):
    require(connection.family == socket.AF_UNIX and connection.getsockname() == LIVE_SOCKETS[company]
            and collector_uid > 0)
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    pid, uid, _gid = struct.unpack("3i", credentials)
    require(pid > 0 and uid == collector_uid)


def serve_once(connection, company, collector_uid, *, read_snapshot=capture, read_directory=capture_directory,
               read_today=capture_today):
    try:
        verify_peer(connection, company, collector_uid)
        with wall_timeout(REQUEST_TIMEOUT):
            operation, account_id = read_request(connection)
    except READ_ERRORS:
        return
    reader = {None: read_snapshot, DIRECTORY_OPERATION: read_directory, TODAY_OPERATION: read_today}[operation]
    reply = reader(company, account_id)
    try:
        connection.settimeout(REPLY_TIMEOUT)
        connection.sendall(encode(reply, ensure_ascii=operation is None) + b"\n")
    except OSError:
        pass


def main(argv):
    if len(argv) != 1 or argv[0] not in APP_IDS:
        return 2
    try:
        company = argv[0]
        query_uid = pwd.getpwnam("oe-q-" + company).pw_uid
        collector_uid = pwd.getpwnam(COLLECTOR_USER).pw_uid
        require(query_uid > 0 and query_uid != collector_uid and os.geteuid() == query_uid)
        with socket.socket(fileno=0) as connection:
            serve_once(connection, company, collector_uid)
        return 0
    except (KeyError, *READ_ERRORS):
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
