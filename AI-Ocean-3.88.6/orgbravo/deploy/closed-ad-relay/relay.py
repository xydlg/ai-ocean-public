"""One-message SSH forced command for one reviewed marketing ad pair."""

from contextlib import closing
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import ssl
import stat
import sys
import time
from urllib.parse import urlencode


TOKEN_SOCKETS = {"orgbravo": "/run/oe-delivery-orgbravo.sock", "orgalpha": "/run/oe-delivery-orgalpha.sock"}
API_HOST = "api.oceanengine.com"
APP_INFO_PATH = "/open_api/2/user/info/"
CA_FILE = "/etc/ssl/certs/ca-certificates.crt"
MAX_DOCUMENT = 2 * 1024 * 1024
MAX_MESSAGE = 4 * 1024 * 1024
MAX_BROKER = 16_384
IO_TIMEOUT = 7
READ_PROOF_MS = 120_000
LAYERS = ("project", "promotion")
PAGE_SIZE = {"project": 100, "promotion": 20}
PROJECT_ALL = {"status": "PROJECT_STATUS_ALL"}
PROMOTION_ALL = {"status_first": "PROMOTION_STATUS_ALL"}
PROMOTION_ACTIVE = {"status_first": "PROMOTION_STATUS_NOT_DELETE"}
DELETED_STATUS = {
    "project": ("PROJECT_STATUS_DELETE", "PROJECT_STATUS_DELETE"),
    "promotion": ("PROMOTION_STATUS_DELETED", "DELETED"),
}
ID_RE = re.compile(r"[1-9][0-9]{0,18}")
CREATE_KEY = re.compile(r"[0-9a-f]{64}")
CONFIG_KEYS = {"version", "company", "accountId", "edition", "appId", "mode", "allowCleanup",
               "authorization", "projectBody", "promotionBody", "sourceProjectId", "sourcePromotionId"}


def route(layer, operation):
    return f"/open_api/v3.0/{layer}/{operation}/"


ROUTES = {(method, route(layer, operation)): (layer, operation)
          for method, operation in (("GET", "list"), ("POST", "create"), ("POST", "delete"))
          for layer in LAYERS}
READ_PERMISSIONS = [f"GET {route(layer, 'list')}" for layer in LAYERS]
CREATE_PERMISSIONS = [f"POST {route(layer, 'create')}" for layer in LAYERS]
DELETE_PERMISSIONS = [f"POST {route(layer, 'delete')}" for layer in LAYERS]
APP_CLOSED_PAIR = {f"/{layer}/{operation}/" for layer, operation in ROUTES.values()}


class RelayError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(condition, code):
    if not condition:
        raise RelayError(code)


def fields(value, required, optional=()):
    return isinstance(value, dict) and set(required) <= value.keys() <= set(required) | set(optional)


def object_pairs(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("duplicate JSON key")
        result[name] = value
    return result


def finite_decimal(value):
    if len(value) > 128 or value in ("NaN", "Infinity", "-Infinity"):
        raise ValueError("unsupported number")
    return Decimal(value)


def integer(value):
    if len(value) > 64:
        raise ValueError("unsupported integer")
    return int(value)


def parse_json(value, code):
    try:
        return json.loads(value, object_pairs_hook=object_pairs, parse_float=finite_decimal,
                          parse_constant=finite_decimal, parse_int=integer)
    except (UnicodeError, ValueError, ArithmeticError, RecursionError) as exc:
        raise RelayError(code) from exc


def exact_json(value):
    """Encode pinned numeric values without conversion to a binary float."""
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(key) + ":" + exact_json(value[key]) for key in sorted(value)) + "}"
    if isinstance(value, list):
        return "[" + ",".join(exact_json(item) for item in value) + "]"
    if isinstance(value, Decimal):
        return str(value)
    return json.dumps(value, allow_nan=False, separators=(",", ":"))


def exact_id(value):
    if type(value) is int:
        value = str(value)
    if isinstance(value, str) and ID_RE.fullmatch(value) and int(value) <= 9_223_372_036_854_775_807:
        return value
    return None


def milliseconds():
    return time.time_ns() // 1_000_000


def timestamp(value):
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(date.timestamp() * 1000) if date.tzinfo else None
    except (OSError, OverflowError, ValueError):
        return None


def iso_utc(value):
    return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def private_file(path, flags, code, *, config=False):
    require(path.is_absolute(), code)
    descriptor = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(descriptor)
        mode = stat.S_IMODE(info.st_mode)
        private = info.st_uid == os.getuid() and mode in (0o400, 0o600)
        installed = config and info.st_uid == 0 and info.st_gid == os.getgid() and mode == 0o640
        require(stat.S_ISREG(info.st_mode) and (private or installed) and info.st_nlink == 1, code)
        return os.fdopen(descriptor, "rb" if flags == os.O_RDONLY else "r+b")
    except BaseException:
        os.close(descriptor)
        raise


def read_config(path):
    try:
        with private_file(path, os.O_RDONLY, "invalid_config", config=True) as handle:
            raw = handle.read(MAX_DOCUMENT + 1)
    except OSError as exc:
        raise RelayError("invalid_config") from exc
    require(len(raw) <= MAX_DOCUMENT, "invalid_config")
    config = parse_json(raw, "invalid_config")
    require(fields(config, {"version", "company", "accountId", "edition", "appId"}, CONFIG_KEYS) and
            type(config["version"]) is int and config["version"] == 1 and config["company"] in ("orgbravo", "orgalpha") and
            config["edition"] == "marketing" and isinstance(config["accountId"], str) and
            exact_id(config["accountId"]) and isinstance(config["appId"], str) and exact_id(config["appId"]) and
            config.get("mode", "read") in ("read", "execute") and type(config.get("allowCleanup", False)) is bool,
            "invalid_config")
    source_project, source_promotion = config.get("sourceProjectId"), config.get("sourcePromotionId")
    require(("sourceProjectId" not in config or isinstance(source_project, str) and exact_id(source_project)) and
            ("sourcePromotionId" not in config or source_project and isinstance(source_promotion, str) and
             exact_id(source_promotion) and source_promotion != source_project), "invalid_config")
    if "projectBody" in config or "promotionBody" in config:
        project, promotion = config.get("projectBody"), config.get("promotionBody")
        require(all(isinstance(body, dict) and body.get("operation") == "DISABLE" and
                    type(body.get("advertiser_id")) is int and exact_id(body["advertiser_id"]) == config["accountId"]
                    for body in (project, promotion)) and "project_id" not in project and
                "promotion_id" not in project and "promotion_id" not in promotion and
                promotion.get("project_id") == "{{project_id}}", "invalid_config")
    return config


def read_broker(company, app_id, now):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(IO_TIMEOUT)
            connection.connect(TOKEN_SOCKETS[company])
            with connection.makefile("rb") as handle:
                raw = handle.read(MAX_BROKER + 1)
    except OSError as exc:
        raise RelayError("credential_unavailable") from exc
    data = parse_line(raw, MAX_BROKER, "credential_unavailable")
    require(isinstance(data, dict) and exact_id(data.get("app_id")) == app_id, "credential_scope_mismatch")
    token, expiry = data.get("access_token"), data.get("access_token_expires_at")
    require(isinstance(token, str) and re.fullmatch(r"[!-~]{1,4096}", token) and
            type(expiry) is int and expiry > now(), "credential_unavailable")
    return token, expiry


def capability(config, credential, now, broker_code=None):
    authorization = config.get("authorization")
    grant = authorization if isinstance(authorization, dict) else {}
    verified, expires = timestamp(grant.get("verifiedAt")), timestamp(grant.get("expiresAt"))
    evidence, permissions = grant.get("evidence"), grant.get("permissions")
    app_id = config["appId"] if credential else None
    granted = bool(credential and isinstance(evidence, str) and 0 < len(evidence) <= 256 and
                   evidence == evidence.strip() and evidence.isprintable() and credential[0] not in evidence and
                   verified is not None and expires is not None and verified <= now < min(expires, credential[1]) and
                   isinstance(permissions, list) and all(isinstance(value, str) for value in permissions))
    read = [permission for permission in READ_PERMISSIONS if granted and permission in permissions]
    data = {"company": config["company"], "accountId": config["accountId"], "edition": config["edition"],
            "appId": app_id, "appIdSuffix": app_id[-4:] if app_id else None, "mode": "read", "permissions": read,
            "createReceiptByKey": read == READ_PERMISSIONS,
            "verifiedAt": grant["verifiedAt"] if granted else None,
            "expiresAt": grant["expiresAt"] if granted else None, "evidence": evidence if granted else None}
    if broker_code:
        data["code"] = broker_code
    elif not granted:
        data["code"] = "authorization_unverified"
    elif read != READ_PERMISSIONS:
        data["code"] = "read_unverified"
    elif config.get("mode") != "execute":
        data["code"] = "policy_denied"
    elif not all(value in permissions for value in CREATE_PERMISSIONS):
        data["code"] = "create_unverified"
    elif "projectBody" not in config:
        data["code"] = "template_unverified"
    else:
        cleanup = DELETE_PERMISSIONS if config.get("allowCleanup") and all(
            value in permissions for value in DELETE_PERMISSIONS) else []
        data.update(mode="execute", code="available", permissions=read + CREATE_PERMISSIONS + cleanup, autonomousCreateByKey=True)
    return data


def list_query(layer, account_id, filtering):
    extra = "delivery_setting" if layer == "project" else "project_id"
    return {"advertiser_id": account_id, "filtering": exact_json(filtering), "page": "1",
            "page_size": str(PAGE_SIZE[layer]),
            "fields": exact_json(["advertiser_id", f"{layer}_id", "status_first", "status", "opt_status", extra])}


def allowed_query(layer, config, query, read_only):
    account_id = config["accountId"]
    base = list_query(layer, account_id, {})
    require(fields(query, base) and all(isinstance(value, str) for value in query.values()), "invalid_request")
    require(query["advertiser_id"] == account_id, "wrong_account")
    require(all(query[key] == base[key] for key in ("page", "page_size")) and
            parse_json(query["fields"], "invalid_request") == parse_json(base["fields"], "invalid_request"),
            "invalid_request")
    filtering = parse_json(query["filtering"], "invalid_request")
    require(isinstance(filtering, dict), "invalid_request")
    ids, parent = filtering.get("ids"), filtering.get("project_id")
    single = isinstance(ids, list) and len(ids) == 1 and type(ids[0]) is int and exact_id(ids[0])
    if layer == "project":
        allowed = filtering == {} or single and filtering == {**PROJECT_ALL, "ids": ids}
    else:
        valid_parent = type(parent) is int and exact_id(parent)
        allowed = filtering == PROMOTION_ACTIVE or valid_parent and (
            filtering == {**PROMOTION_ACTIVE, "project_id": parent} or
            single and parent != ids[0] and filtering == {**PROMOTION_ALL, "ids": ids, "project_id": parent})
    require(allowed, "invalid_request")
    if read_only:
        source = config.get("sourceProjectId" if layer == "project" else "sourcePromotionId")
        require(source and single and exact_id(ids[0]) == source and
                (layer == "project" or exact_id(parent) == config["sourceProjectId"]), "denied_scope")
    return list_query(layer, account_id, filtering), filtering


def api_request(method, path, token, *, query=None, body=None):
    target = path + ("?" + urlencode(query) if query else "")
    headers = {"Access-Token": token, "Accept": "application/json", "Accept-Encoding": "identity",
               "Cache-Control": "no-cache"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        context = ssl.create_default_context(cafile=CA_FILE)
        with closing(http.client.HTTPSConnection(API_HOST, 443, timeout=IO_TIMEOUT, context=context)) as connection:
            connection.request(method, target, body, headers)
            response = connection.getresponse()
            length = response.getheader("Content-Length")
            require(200 <= response.status < 300 and (length is None or
                    length.isascii() and length.isdigit() and len(length) <= 8 and int(length) <= MAX_DOCUMENT),
                    "upstream_unavailable")
            raw = response.read(MAX_DOCUMENT + 1)
        require(0 < len(raw) <= MAX_DOCUMENT, "upstream_unavailable")
        return raw.decode("utf-8")
    except (OSError, ValueError, http.client.HTTPException) as exc:
        raise RelayError("upstream_unavailable") from exc


def contains_token(value, token):
    if isinstance(value, str):
        return token in value
    if isinstance(value, list):
        return any(contains_token(item, token) for item in value)
    if isinstance(value, dict):
        return any(key.casefold() in ("access_token", "refresh_token", "access-token") or
                   contains_token(key, token) or contains_token(item, token) for key, item in value.items())
    return False


def upstream(send, method, path, credential, **kwargs):
    token = credential[0]
    raw = send(method, path, token, **kwargs)
    value = parse_json(raw, "upstream_unavailable")
    require(isinstance(value, dict) and token not in raw and not contains_token(value, token), "upstream_unavailable")
    return raw, value


def owner(value, account_id, required=False):
    return isinstance(value, dict) and (exact_id(value.get("advertiser_id")) == account_id or
                                       not required and "advertiser_id" not in value)


def successful(value, account_id):
    return (type(value.get("code")) in (str, int) and str(value["code"]) == "0" and owner(value, account_id) and
            owner(value.get("data"), account_id))


def checked_page(value, layer, account_id, filtering):
    require(successful(value, account_id), "target_unverified")
    data = value["data"]
    page, rows = data.get("page_info"), data.get("list")
    require(isinstance(page, dict) and isinstance(rows, list), "target_unverified")
    size, total, pages = PAGE_SIZE[layer], page.get("total_number"), page.get("total_page")
    require(all(type(page.get(key)) is int for key in ("page", "page_size", "total_number", "total_page")) and
            page["page"] == 1 and page["page_size"] == size and total >= 0 and len(rows) == min(total, size) and
            (pages == (total + size - 1) // size or (total == 0 and pages == 1)), "target_unverified")
    seen = set()
    for row in rows:
        require(owner(row, account_id, True), "upstream_scope_mismatch")
        row_id = exact_id(row.get(f"{layer}_id"))
        require(row_id and row_id not in seen and
                ("ids" not in filtering or row_id == exact_id(filtering["ids"][0])) and
                (layer == "project" or exact_id(row.get("project_id")) and
                 ("project_id" not in filtering or exact_id(row["project_id"]) == exact_id(filtering["project_id"]))),
                "upstream_scope_mismatch")
        seen.add(row_id)
    return total, rows


def exact_list(send, credential, layer, account_id, filtering):
    _, value = upstream(send, "GET", route(layer, "list"), credential, query=list_query(layer, account_id, filtering))
    return checked_page(value, layer, account_id, filtering)


def receipt_id(envelope):
    value = envelope.get("request_id")
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,128}", value) else None


def object_status(row, layer):
    primary, legacy = row.get("status_first"), row.get("status")
    expected_primary, expected_legacy = DELETED_STATUS[layer]
    require((primary is not None or legacy is not None) and
            all(value is None or isinstance(value, str) and value for value in (primary, legacy)) and
            (primary is None or legacy is None or
             (primary == expected_primary) == (legacy == expected_legacy)), "target_unverified")
    if primary == expected_primary or legacy == expected_legacy:
        return "deleted"
    opt_status = row.get("opt_status")
    if opt_status == "DISABLE":
        return "closed"
    return "open" if opt_status == "ENABLE" else "unconfirmed"


def app_has_closed_pair(config, credential, send):
    try:
        _, value = upstream(send, "GET", APP_INFO_PATH, credential)
    except RelayError:
        return False
    data = value.get("data")
    if (type(value.get("code")) not in (str, int) or str(value["code"]) != "0" or
            not isinstance(data, dict) or exact_id(data.get("app_id")) != config["appId"]):
        return False
    paths = data.get("token_api_list")
    return isinstance(paths, list) and all(isinstance(path, str) for path in paths) and APP_CLOSED_PAIR <= set(paths)


def live_read_capability(config, credential, data, send, now):
    project, promotion = config.get("sourceProjectId"), config.get("sourcePromotionId")
    if not project or not promotion:
        return data
    account_id = config["accountId"]
    filters = ({**PROJECT_ALL, "ids": [int(project)]},
               {**PROMOTION_ALL, "ids": [int(promotion)], "project_id": int(project)})
    receipts = []
    try:
        for layer, filtering in zip(LAYERS, filters):
            _, value = upstream(send, "GET", route(layer, "list"), credential,
                                query=list_query(layer, account_id, filtering))
            total, rows = checked_page(value, layer, account_id, filtering)
            require(total == 1, "read_unverified")
            current = object_status(rows[0], layer)
            require(current in ("closed", "open") or current == "unconfirmed" and layer == "promotion" and
                    rows[0].get("opt_status") in ("DISABLE_BY_QUOTA", "FROZEN"), "read_unverified")
            receipt = receipt_id(value)
            require(receipt is not None and receipt not in receipts, "read_unverified")
            receipts.append(receipt)
        verified = now()
        expiry = min(verified + READ_PROOF_MS, credential[1])
        require(verified < expiry, "credential_unavailable")
    except RelayError as exc:
        data["code"] = exc.code
        return data
    data.update(code="read_verified", permissions=READ_PERMISSIONS.copy(),
                verifiedAt=iso_utc(verified), expiresAt=iso_utc(expiry), evidence=" · ".join(receipts))
    if app_has_closed_pair(config, credential, send):
        data["appApiCoverage"] = "closed_pair"
    return data


def read_target(send, credential, layer, account_id, object_id, parent_id=None):
    filtering = {**(PROJECT_ALL if layer == "project" else PROMOTION_ALL), "ids": [int(object_id)]}
    if parent_id is not None:
        filtering["project_id"] = int(parent_id)
    total, rows = exact_list(send, credential, layer, account_id, filtering)
    require(total <= 1, "target_unverified")
    if total == 0:
        return "absent"
    return object_status(rows[0], layer)


def identity(config):
    # Renewal and a temporary read-only policy must keep the original dispatch claims.
    keys = ("company", "accountId", "edition", "appId", "projectBody", "promotionBody", "sourceProjectId", "sourcePromotionId")
    return sha256(exact_json([config.get(key) for key in keys]).encode("ascii")).hexdigest()


def state_path(directory):
    require(directory.is_absolute(), "state_unavailable")
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and
            stat.S_IMODE(info.st_mode) == 0o700, "state_unavailable")
    database = directory / "relay.sqlite3"
    for filename in ("relay.sqlite3-journal", "relay.sqlite3-wal", "relay.sqlite3-shm"):
        try:
            with private_file(directory / filename, os.O_RDONLY, "state_unavailable"):
                pass
        except FileNotFoundError:
            pass
    return database


def open_state(directory, config):
    database = state_path(directory)
    with private_file(database, os.O_RDWR | os.O_CREAT, "state_unavailable"):
        pass
    db = sqlite3.connect(database, timeout=3)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=FULL")
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS config (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), binding TEXT NOT NULL)")
            schema = """CREATE TABLE IF NOT EXISTS dispatch (
                layer TEXT NOT NULL CHECK (layer IN ('project','promotion')), pair_key TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL, object_id TEXT UNIQUE, create_receipt TEXT,
                deleted_at INTEGER, delete_ack INTEGER NOT NULL DEFAULT 0, delete_receipt TEXT, request_key TEXT,
                PRIMARY KEY(layer,pair_key)
            )"""
            db.execute(schema)
            columns = [col["name"] for col in db.execute("PRAGMA table_info(dispatch)")]
            if "pair_key" not in columns:
                db.execute("ALTER TABLE dispatch RENAME TO legacy_dispatch")
                db.execute(schema)
                keep = "layer,created_at,object_id,create_receipt,deleted_at,delete_ack,delete_receipt"
                if "request_key" in columns:
                    keep += ",request_key"
                db.execute(f"INSERT INTO dispatch({keep}) SELECT {keep} FROM legacy_dispatch")
                db.execute("DROP TABLE legacy_dispatch")
            elif "request_key" not in columns:
                db.execute("ALTER TABLE dispatch ADD COLUMN request_key TEXT")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS dispatch_create_key ON dispatch(request_key)")
            db.execute("CREATE INDEX IF NOT EXISTS dispatch_unconfirmed ON dispatch(pair_key) WHERE object_id IS NULL")
            db.execute("INSERT OR IGNORE INTO config VALUES (1, ?)", (identity(config),))
            require(db.execute("SELECT binding FROM config").fetchone()[0] == identity(config), "state_scope_mismatch")
        return db
    except BaseException:
        db.close()
        raise


def layer_state(db, layer, pair=""):
    return db.execute("SELECT * FROM dispatch WHERE layer=? AND pair_key=?", (layer, pair)).fetchone()


def create_receipt(config, directory, message):
    require(fields(message, {"action", "company", "accountId", "edition", "layer", "parentId", "requestKey"}) and
            all(message[key] == config[key] for key in ("company", "accountId", "edition")), "invalid_request")
    layer, parent, key = (message[name] for name in ("layer", "parentId", "requestKey"))
    require(layer in LAYERS and isinstance(key, str) and CREATE_KEY.fullmatch(key) and
            (layer == "project" and parent is None or layer == "promotion" and
             isinstance(parent, str) and exact_id(parent)), "invalid_request")
    receipt = {name: message[name] for name in ("company", "accountId", "edition", "layer", "parentId", "requestKey")}
    receipt.update(source="request_receipt", status="unknown")
    try:
        path = state_path(directory)
        with private_file(path, os.O_RDONLY, "state_unavailable"):
            pass
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            binding = db.execute("SELECT binding FROM config WHERE singleton=1").fetchone()
            require(binding and binding["binding"] == identity(config), "state_scope_mismatch")
            if any(col["name"] == "request_key" for col in db.execute("PRAGMA table_info(dispatch)")):
                row = db.execute("SELECT * FROM dispatch WHERE layer=? AND request_key=?",
                                 (layer, key)).fetchone()
                project = None
                if layer == "promotion" and row:
                    project = layer_state(db, "project", row["pair_key"]) if "pair_key" in row.keys() else db.execute(
                        "SELECT * FROM dispatch WHERE layer='project'").fetchone()
                if row and exact_id(row["object_id"]) and (parent is None or project and project["object_id"] == parent):
                    receipt.update(status="created", id=row["object_id"], platformRequestId=row["create_receipt"])
    except FileNotFoundError:
        pass
    except (OSError, sqlite3.Error) as exc:
        raise RelayError("state_unavailable") from exc
    return {"ok": True, "receipt": receipt}


def write_target(db, layer, operation, value, config, pair=""):
    """Check local claims, including again while holding the final dispatch lock."""
    current = layer_state(db, layer, pair)
    project = layer_state(db, "project", pair)
    parent = project["object_id"] if layer == "promotion" and project else None
    if operation == "create":
        require(current is None, "already_claimed")
        require(not db.execute("SELECT 1 FROM dispatch WHERE pair_key<>? AND object_id IS NULL LIMIT 1",
                               (pair,)).fetchone(), "earlier_request_unknown")
        expected = config[f"{layer}Body"]
        if layer == "promotion":
            require(parent and project["deleted_at"] is None, "parent_unverified")
            require(exact_id(value.get("project_id")) == parent, "parent_unverified")
            expected = {**expected, "project_id": int(parent)}
        require(exact_json(value) == exact_json(expected), "payload_mismatch")
        return parent, None, expected

    key = f"{layer}_ids"
    ids = value.get(key)
    target = exact_id(ids[0]) if isinstance(ids, list) and len(ids) == 1 and type(ids[0]) is int else None
    require(fields(value, {"advertiser_id", key}) and target and current and current["object_id"] == target and
            target not in (config.get("sourceProjectId"), config.get("sourcePromotionId")), "target_unverified")
    require(current["deleted_at"] is None, "already_claimed")
    if layer == "promotion":
        require(parent and project["deleted_at"] is None, "parent_unverified")
    else:
        child = layer_state(db, "promotion")
        require(child is None or (child["object_id"] and child["deleted_at"] is not None), "children_present")
    return parent, current["object_id"], value


def verify_write_state(db, send, credential, config, layer, operation, parent, object_id):
    account_id = config["accountId"]
    if operation == "create":
        if parent is not None:
            require(read_target(send, credential, "project", account_id, parent) == "closed", "parent_unverified")
        return
    require(read_target(send, credential, layer, account_id, object_id, parent) == "closed", "target_unverified")
    if layer == "project":
        child = layer_state(db, "promotion")
        if child:
            child_status = read_target(send, credential, "promotion", account_id, child["object_id"], object_id)
            require(child_status == "deleted" or child_status == "absent" and child["delete_ack"], "children_present")
        total, _ = exact_list(send, credential, "promotion", account_id,
                              {**PROMOTION_ACTIVE, "project_id": int(object_id)})
        require(total == 0, "children_present")


def record_response(db, layer, operation, envelope, config, parent, object_id, pair=""):
    account_id = config["accountId"]
    if not successful(envelope, account_id):
        require(owner(envelope, account_id) and envelope.get("data") in (None, {}), "upstream_scope_mismatch")
        return
    require(parent is None or all("project_id" not in row or exact_id(row["project_id"]) == parent
                                  for row in (envelope, envelope["data"])), "upstream_scope_mismatch")
    data = envelope["data"]
    audit = receipt_id(envelope)
    with db:
        if operation == "create":
            new_id = exact_id(data.get(f"{layer}_id"))
            if new_id and new_id not in (parent, config.get("sourceProjectId"), config.get("sourcePromotionId")):
                if not db.execute("SELECT 1 FROM dispatch WHERE object_id=?", (new_id,)).fetchone():
                    db.execute("UPDATE dispatch SET object_id=?, create_receipt=? WHERE layer=? AND pair_key=?",
                               (new_id, audit, layer, pair))
                    return
            raise RelayError("upstream_unknown")
        deleted_ids, errors = data.get(f"{layer}_ids"), data.get("errors")
        if isinstance(deleted_ids, list) and len(deleted_ids) == 1 and exact_id(deleted_ids[0]) == object_id and (
                errors is None or errors == []):
            db.execute("UPDATE dispatch SET delete_ack=1, delete_receipt=? WHERE layer=? AND pair_key=?", (audit, layer, pair))


def write_request(config_path, state_dir, config, credential, message, layer, operation, send, now):
    pair = message.get("autonomousRequest", "")
    permission = capability(config, credential, now())
    require(permission["mode"] == "execute", permission["code"])
    require("POST " + route(layer, operation) in permission["permissions"], "cleanup_unverified")
    value = parse_json(message["body"], "invalid_request")
    require(isinstance(value, dict) and type(value.get("advertiser_id")) is int and
            exact_id(value["advertiser_id"]) == config["accountId"], "wrong_account")
    try:
        with closing(open_state(state_dir, config)) as db:
            parent, object_id, body = write_target(db, layer, operation, value, config, pair)
            encoded = exact_json(body).encode("ascii")
            require(len(encoded) <= MAX_DOCUMENT, "invalid_request")
            verify_write_state(db, send, credential, config, layer, operation, parent, object_id)
            with db:
                db.execute("BEGIN IMMEDIATE")
                require(write_target(db, layer, operation, value, config, pair) == (parent, object_id, body), "target_unverified")
                if operation == "create":
                    db.execute("INSERT INTO dispatch(layer,pair_key,created_at,request_key) VALUES (?,?,?,?)",
                               (layer, pair, now(), message.get("requestKey")))
                else:
                    db.execute("UPDATE dispatch SET deleted_at=? WHERE layer=? AND pair_key=?", (now(), layer, pair))
            # The durable claim precedes dispatch. Even a lost or ambiguous response consumes it.
            current = read_config(config_path)
            permission = capability(current, credential, now())
            require(permission["mode"] == "execute", permission["code"])
            require("POST " + route(layer, operation) in permission["permissions"], "cleanup_unverified")
            require(identity(current) == identity(config), "state_scope_mismatch")
            response, envelope = upstream(send, "POST", message["path"], credential, body=encoded)
            record_response(db, layer, operation, envelope, config, parent, object_id, pair)
            return response
    except (OSError, sqlite3.Error) as exc:
        raise RelayError("state_unavailable") from exc


def handle(message, config_path, state_dir, *, broker=read_broker, send=api_request, now=milliseconds):
    config = read_config(config_path)
    if message == {"action": "status"}:
        try:
            credential = broker(config["company"], config["appId"], now)
        except RelayError as exc:
            return {"ok": True, "capability": capability(config, None, now(), exc.code)}
        data = capability(config, credential, now())
        if config.get("mode", "read") == "read" and "authorization" not in config:
            data = live_read_capability(config, credential, data, send, now)
        return {"ok": True, "capability": data}

    if isinstance(message, dict) and message.get("action") == "create_receipt":
        credential = broker(config["company"], config["appId"], now)
        require(capability(config, credential, now())["createReceiptByKey"], "read_unverified")
        return create_receipt(config, state_dir, message)

    if isinstance(message, dict) and message.get("action") == "template_check":
        require(fields(message, {"action", "company", "accountId", "edition", "projectBody", "promotionBody"}) and
                all(message[key] == config[key] for key in ("company", "accountId", "edition")) and
                all(isinstance(message[key], str) and len(message[key]) <= MAX_DOCUMENT
                    for key in ("projectBody", "promotionBody")), "invalid_request")
        credential = broker(config["company"], config["appId"], now)
        grant = capability(config, credential, now())
        match = grant["mode"] == "execute" and all(exact_json(parse_json(message[key], "invalid_request")) ==
                    exact_json(config[key]) for key in ("projectBody", "promotionBody"))
        return {"ok": True, "company": config["company"], "accountId": config["accountId"],
                "edition": config["edition"], "matches": match}

    require(fields(message, {"action", "method", "path"}, {"query", "body", "requestKey", "autonomousRequest"}) and message["action"] == "request" and
            isinstance(message["method"], str) and isinstance(message["path"], str), "invalid_request")
    method, path = message["method"], message["path"]
    require((method, path) in ROUTES, "denied_route")
    layer, operation = ROUTES[method, path]
    if "requestKey" in message:
        require(operation == "create" and isinstance(message["requestKey"], str) and
                CREATE_KEY.fullmatch(message["requestKey"]), "invalid_request")
    if "autonomousRequest" in message:
        pair = message["autonomousRequest"]
        require(operation == "create" and isinstance(pair, str) and re.fullmatch(r"auto-create-[0-9a-f]{64}", pair) and
                message.get("requestKey") == sha256(exact_json([pair, layer, "create", 1]).encode("ascii")).hexdigest(),
                "invalid_request")
    if operation == "list":
        require("body" not in message and "query" in message, "invalid_request")
        credential = broker(config["company"], config["appId"], now)
        permitted = capability(config, credential, now())
        query, filtering = allowed_query(layer, config, message["query"], permitted["mode"] != "execute")
        response, value = upstream(send, "GET", path, credential, query=query)
        if str(value.get("code")) == "0":
            checked_page(value, layer, config["accountId"], filtering)
        else:
            require(owner(value, config["accountId"]) and value.get("data") in (None, {}), "upstream_scope_mismatch")
    else:
        require("query" not in message and isinstance(message.get("body"), str) and
                len(message["body"]) <= MAX_DOCUMENT, "invalid_request")
        credential = broker(config["company"], config["appId"], now)
        response = write_request(config_path, state_dir, config, credential, message, layer, operation, send, now)
    return {"ok": True, "envelopeText": response}


def parse_line(raw, max_bytes, code):
    line = raw.removesuffix(b"\n")
    require(0 < len(raw) <= max_bytes and b"\n" not in line and b"\r" not in line, code)
    try:
        text = line.decode("utf-8")
    except UnicodeError as exc:
        raise RelayError(code) from exc
    return parse_json(text, code)


def timeout(_signum, _frame):
    raise RelayError("timeout")


def main(argv):
    os.umask(0o077)
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(40)
    try:
        require(len(argv) == 3, "invalid_config")
        message = parse_line(sys.stdin.buffer.read(MAX_MESSAGE + 1), MAX_MESSAGE, "invalid_request")
        result = handle(message, Path(argv[1]), Path(argv[2]))
    except RelayError as exc:
        result = {"ok": False, "code": exc.code}
    except Exception:
        result = {"ok": False, "code": "internal_error"}
    finally:
        signal.alarm(0)
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))


if __name__ == "__main__":
    main(sys.argv)
