#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import sqlite3
import stat
import time
from contextlib import closing, contextmanager
from pathlib import Path

COMPANY = "orgalpha"
DATABASE = "orgalpha-v2.sqlite"
BACKUP = re.compile(r"orgalpha-([1-9][0-9]{0,15})-([0-9a-f]{64})\.sqlite")
FRESH_MS = 5 * 60_000
CORE = set("""
    td_center_account td_center_detail td_center_detail_throttle td_center_directory
    td_center_point td_center_read_throttle td_center_throttle td_center_watch
    td_control_receipt td_maintenance_alert td_maintenance_backup td_roster_audit
    td_roster_candidate td_session_archive td_settlement td_team_administrator
    td_team_audit td_team_operator td_timeline orgalpha_spi_inbox orgalpha_spi_nonces
""".split())
SELECTION = {"td_selection", "td_selection_account", "td_selection_audit"}
AGENT_TABLES = {"td_knowledge_agent_events", "td_knowledge_contribution_access"}
OPERATOR_EVIDENCE = {"td_knowledge_pairs", "td_knowledge_transitions"}
SAFETY = set("""
    td_safety_block td_safety_event td_safety_flight td_safety_grant td_safety_object_check
    td_safety_policy td_safety_review td_safety_room_block td_safety_watch
""".split())
DECISIONS = {"knowledge_decision_history", "knowledge_decision_versions", "knowledge_decision_capture"}
OPTIONAL = {"td_center_detail_peaks", "td_safety_block_version", "td_control_attribution",
            "td_expert_release", "td_control_step", "td_cold_trial", "td_growth_cluster", "td_growth_assignment", "td_growth_design",
            "td_project_publication", "td_managed_limits", "td_activity_session", "td_activity_record", "td_timeline_revision",
            "td_managed_lease", "td_maintenance_restore", "td_settlement_report",
            "td_settlement_scope", "td_settlement_overlap", "td_learning_secret", "td_knowledge_access",
            "td_knowledge_cards", "td_knowledge_mirror", "td_knowledge_rooms", "td_knowledge_stages"}
EXPERIENCE = {
    "dd_operator_points": ("identity through evidenceAt spendFen payments corrected", "TIIIII", 2),
    "dd_operator_sessions": ("identity seal endedAt availableAt payload digest", "TTIITT", 1),
    "dd_operator_episodes": ("identity seal endedAt availableAt payload digest", "TTIITT", 1),
    "dd_experience_anchors": ("roomId startedAt awemeId anchorId", "TITT", 1),
    "dd_operator_pauses": ("identity at", "TI", 2),
    "dd_operator_notes": ("id updatedAt payload digest", "TITT", 1),
}
OPTIONAL |= EXPERIENCE.keys() | {"dd_ad_closure", "dd_ad_closure_sample", "dd_order_settings", "dd_ad_archive", "dd_ad_window", "dd_knowledge_retained",
                                 "dd_knowledge_identity", "dd_operator_reservations", "dd_detached_ad_peaks"}


class InvalidState(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise InvalidState(reason)


def unique_fields(items):
    value = dict(items)
    require(len(value) == len(items), "duplicate_json_field")
    return value


def nonfinite_number(_value):
    raise InvalidState("invalid_json_number")


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_fields, parse_constant=nonfinite_number)


def digest(items):
    return hashlib.sha256(json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def private_file(path, owners, modes):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
            stat.S_IMODE(info.st_mode) in modes and info.st_uid in owners, "unsafe_file")
    return info


def private_dir(path, owner):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700 and
            info.st_uid == owner, "unsafe_directory")
    return info


def inventory(root, owner):
    records = {}

    def visit(path):
        records[path] = private_dir(path, owner)
        for child in path.iterdir():
            require(not child.name.endswith(("-journal", "-wal", "-shm")), "database_sidecar")
            if path == root:
                require(child.name in {DATABASE, "backups", "creation"}, "unexpected_state_entry")
            if child.is_symlink():
                raise InvalidState("symlink_in_state")
            if child.is_dir():
                require(path == root or root / "creation" in child.parents, "unexpected_directory")
                visit(child)
                continue
            modes = (0o400, 0o600) if root / "creation" in child.parents else (0o600,)
            records[child] = private_file(child, {owner}, modes)

    visit(root)
    require(root / DATABASE in records and stat.S_ISREG(records[root / DATABASE].st_mode), "missing_database")
    for subdir in ("backups", "creation"):
        require(root / subdir not in records or stat.S_ISDIR(records[root / subdir].st_mode), "invalid_state_layout")
    return records


@contextmanager
def checked_file(path, expected):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        require(identity(os.fstat(fd)) == identity(expected), "input_changed")
        yield source
        require(identity(os.fstat(fd)) == identity(expected), "input_changed")


def hash_inventory(root, records):
    files = {}
    tree = hashlib.sha256()
    for path, info in sorted(records.items()):
        if stat.S_ISDIR(info.st_mode):
            value = b"directory"
        else:
            with checked_file(path, info) as source:
                content = hashlib.sha256()
                while block := source.read(1024 * 1024):
                    content.update(block)
                files[path] = content.hexdigest()
            value = files[path].encode()
        tree.update(os.fsencode(path.relative_to(root)) + b"\0" + value + b"\n")
    return files, tree.hexdigest()


def one(db, sql, args=()):
    return db.execute(sql, args).fetchone()[0]


@contextmanager
def database(path, info):
    require(not any(os.path.lexists(str(path) + ext) for ext in ("-wal", "-shm", "-journal")), "database_sidecar")
    with checked_file(path, info) as source:
        header = source.read(20)
        require(header[:16] == b"SQLite format 3\x00" and header[18:] == b"\x01\x01", "invalid_or_wal_database")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0)) as db:
        db.row_factory = sqlite3.Row
        db.executescript("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN")
        require(one(db, "PRAGMA integrity_check(1)") == "ok", "integrity_check_failed")
        require(db.execute("PRAGMA foreign_key_check").fetchone() is None, "foreign_key_check_failed")
        yield db


def valid_room_id(value):
    return isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,31}", value)


def fingerprint(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)


def timestamp(value):
    return type(value) is int and 0 < value <= 8_640_000_000_000_000


def metric(value):
    return type(value) is int and 0 <= value <= 9_007_199_254_740_991


def check_knowledge_schema(db, table, expected, primary, reason):
    columns = db.execute("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid", (table,)).fetchall()
    keys = {key: i for i, key in enumerate(primary.split(), 1)}
    require(one(db, """SELECT count(*) FROM pragma_table_list WHERE schema='main' AND name=?
                       AND type='table' AND wr=1 AND strict=1""", (table,)) == 1 and
            [row[1:3] for row in columns] == expected and
            all(row["notnull"] and not row["hidden"] and row["pk"] == keys.get(row["name"], 0) for row in columns),
            reason)


def check_capture(db, at):
    expected = [("company", "TEXT"), ("identity", "TEXT"), ("seq", "INTEGER"), ("evidenceAt", "INTEGER"),
                ("payload", "TEXT"), ("seal", "TEXT")]
    check_knowledge_schema(db, "knowledge_decision_capture", expected, "company identity seq", "invalid_capture_schema")
    # 过期场次每批只清理最早的 512 条，可能留下连续的尾段。
    day, offset = 86_400_000, 8 * 3_600_000
    cutoff = ((at + offset) // day - 29) * day - offset
    previous = None
    for row in db.execute("SELECT * FROM knowledge_decision_capture ORDER BY company,identity,seq"):
        company, key, seq, evidence, payload, seal = row
        require(company == COMPANY, "invalid_capture_company")
        require(digest(row[:-1]) == seal, "invalid_capture_seal")
        require(fingerprint(key) and timestamp(evidence) and metric(seq) and seq > 0, "invalid_capture_identity")
        if key != previous:
            partial = seq != 1
            last_seq, last_at, observed = seq - 1, 0, 0
        require(seq == last_seq + 1 and last_at <= evidence and (not partial or evidence < cutoff),
                "invalid_capture_sequence")
        point = decode(payload)
        require(isinstance(point, dict) and point.get("status") in ("LIVING", "PAUSE") and
                type(point.get("corrected")) is bool and timestamp(point.get("observedAt")) and
                observed <= point["observedAt"] <= evidence < point["observedAt"] + FRESH_MS, "invalid_capture_payload")
        previous, last_seq, last_at, observed = key, seq, evidence, point["observedAt"]
        if point["status"] == "PAUSE":
            require(point.keys() == {"status", "observedAt", "corrected"}, "invalid_capture_payload")
            continue
        first, through = point.get("firstAt"), point.get("through")
        require(timestamp(first) and timestamp(through) and first <= through <= observed and
                through - first <= 60_000 and evidence - first < FRESH_MS and
                metric(point.get("spendFen")) and metric(point.get("total")), "invalid_capture_payload")


def check_decisions(db, tables, at):
    # 早期版本只保存当前复盘，后续版本同时创建采样表和修订表。
    require(tables & DECISIONS == {"knowledge_decision_history"} or DECISIONS <= tables, "incomplete_decision_tables")
    if "knowledge_decision_capture" in tables:
        check_capture(db, at)
    expected = [("roomId", "TEXT"), ("seal", "TEXT"), ("status", "TEXT"), ("source", "TEXT"),
                ("availableAt", "INTEGER"), ("recordedAt", "INTEGER"), ("payload", "TEXT"), ("digest", "TEXT")]
    for table, primary in (("knowledge_decision_history", "roomId"), ("knowledge_decision_versions", "digest")):
        if table not in tables:
            continue
        check_knowledge_schema(db, table, expected, primary, "invalid_decision_schema")
        for row in db.execute(f'SELECT * FROM "{table}"'):
            room, seal, status, source, available, recorded, payload, checksum = row
            require(digest([COMPANY, *row[:-1]]) == checksum, "invalid_decision_digest")
            require(valid_room_id(room) and fingerprint(seal) and timestamp(available) and
                    timestamp(recorded) and available <= recorded, "invalid_decision_record")
            if source:
                require(fingerprint(source) and status in ("analyzed", "empty", "pending", "quarantine"),
                        "invalid_decision_source")
            else:
                require(primary == "roomId" and available == recorded and status in ("pending", "scope", "receipt"),
                        "invalid_decision_source")
            data = decode(payload)
            # 2.9 复盘尚无版本字段，升级时会原样归档到修订表。
            legacy = isinstance(data, dict) and data.keys() == {"records", "holds"}
            require(isinstance(data, dict) and (legacy or isinstance(data.get("version"), str) and
                    re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", data["version"])) and
                    all(isinstance(items, list) and all(isinstance(item, dict) for item in items)
                        for items in (data.get("records"), data.get("holds"), data.get("boosts", []))),
                    "invalid_decision_payload")
            if not source:
                require(not data["records"] and not data["holds"] and not data.get("boosts"), "invalid_decision_payload")
            if primary == "digest":
                require(data["records"] or data.get("boosts"), "invalid_decision_payload")


def check_retained(db):
    expected = [("roomId", "TEXT"), ("revision", "INTEGER"), ("endedAt", "INTEGER"),
                ("recordedAt", "INTEGER"), ("payload", "TEXT"), ("active", "INTEGER")]
    check_knowledge_schema(db, "dd_knowledge_retained", expected, "roomId", "invalid_retained_schema")
    for room, revision, ended, recorded, payload, active in db.execute("SELECT * FROM dd_knowledge_retained"):
        data = decode(payload)
        require(isinstance(data, dict), "invalid_retained_record")
        checksum = data.pop("digest", None)
        require(checksum == digest(["orgalpha-ad-archive:1", revision, recorded, data]), "invalid_retained_digest")
        require(active == 1 and metric(revision) and valid_room_id(room) and data.get("roomId") == room and
                data.get("company") == COMPANY and data.get("status") == "END" and valid_room_id(data.get("anchorId")) and
                type(data.get("corrected")) is bool and type(data.get("historyOnly")) is bool and
                timestamp(data.get("startedAt")) and timestamp(ended) and data.get("endedAt") == ended and
                timestamp(data.get("observedAt")) and timestamp(recorded) and
                data["startedAt"] < ended <= data["observedAt"] - 900_000 and data["observedAt"] <= recorded,
                "invalid_retained_record")
        ids = account_ids(data.get("accountIds"))
        ad = data.get("orderAnalysis")
        require(ids and isinstance(ad, dict) and ad.get("mode") in ("auto", "ad") and ad.get("source") == "ad" and
                ad.get("scope") == "room" and ad.get("from") == data["startedAt"] and ad.get("through") == ended and
                ad.get("covered") == ad.get("total") == len(ids) and metric(ad.get("count")) and
                metric(ad.get("spendFen")), "invalid_retained_analysis")
        count, spend = ad["count"], ad["spendFen"]
        cost = (spend + count // 2) // count if spend and count else None
        require(ad["costFen"] == cost and all(value is None or metric(value) and 0 < value <= 1_000_000_000
                for value in (ad["targetCostFen"], ad["targetCount"])), "invalid_retained_analysis")


def check_detached_ad_peaks(db):
    expected = [("accountId", "TEXT"), ("roomId", "TEXT"), ("at", "INTEGER"), ("peak", "TEXT")]
    check_knowledge_schema(db, "dd_detached_ad_peaks", expected, "accountId roomId", "invalid_ad_peak_schema")
    fields = {"roomId", "anchorId", "awemeId", "startedAt", "at", "paid", "fen", "selectedAt"}
    for account, room, stamp, raw in db.execute("SELECT * FROM dd_detached_ad_peaks"):
        peak = decode(raw)
        require(valid_room_id(account) and valid_room_id(room) and timestamp(stamp) and
                isinstance(peak, dict) and peak.keys() <= fields and peak.get("roomId") == room and
                timestamp(peak.get("at")) and peak["at"] == stamp and valid_room_id(peak.get("anchorId")) and
                isinstance(peak.get("awemeId"), str) and re.fullmatch(r"\S{1,128}", peak["awemeId"]) and
                timestamp(peak.get("startedAt")) and peak["startedAt"] <= stamp and
                metric(peak.get("selectedAt")) and all(metric(peak.get(k, 0)) for k in ("paid", "fen")) and
                (peak.get("paid") or peak.get("fen")), "invalid_ad_peak")


def check_experience(db, tables):
    if not tables & (EXPERIENCE.keys() | {"dd_knowledge_identity", "dd_operator_reservations"}):
        return
    require(EXPERIENCE.keys() <= tables, "incomplete_operator_catalog")
    catalog = EXPERIENCE.copy()
    if "dd_knowledge_identity" in tables:
        catalog["dd_knowledge_identity"] = ("identity roomId endedAt", "TTI", 1)
    if "dd_operator_reservations" in tables:
        catalog["dd_operator_reservations"] = EXPERIENCE["dd_operator_sessions"]
    for name, (columns, types, keys) in catalog.items():
        names = columns.split()
        expected = [(key, "TEXT" if kind == "T" else "INTEGER") for key, kind in zip(names, types)]
        check_knowledge_schema(db, name, expected, " ".join(names[:keys]), "invalid_operator_catalog_schema")
    if "dd_knowledge_identity" in tables:
        for key, room, ended, session in db.execute("""
                SELECT i.*, s.identity FROM dd_knowledge_identity i LEFT JOIN dd_operator_sessions s USING(identity)"""):
            require(fingerprint(key) and valid_room_id(room) and timestamp(ended) and session == key,
                    "invalid_knowledge_identity")
    for name in ("dd_operator_sessions", "dd_operator_episodes", "dd_operator_reservations"):
        if name not in tables:
            continue
        for key, seal, ended, available, payload, checksum in db.execute(f'SELECT * FROM "{name}"'):
            require(digest([key, seal, available, payload]) == checksum, "invalid_operator_catalog_digest")
            items = decode(payload)
            if name == "dd_operator_reservations":
                session = db.execute("SELECT seal,endedAt FROM dd_operator_sessions WHERE identity=?", (key,)).fetchone()
                require(session and (session["seal"] != seal or session["endedAt"] == ended) and
                        fingerprint(key) and fingerprint(seal) and timestamp(ended) and timestamp(available) and
                        available >= ended + 900_000 and isinstance(items, list) and items and
                        all(isinstance(item, dict) and timestamp(item.get("at")) and
                            item["at"] % 1000 == 0 and item["at"] + 1000 == item.get("until") <= ended and
                            metric(item.get("fen")) and
                            0 < item["fen"] < 1_000_000_000_000 for item in items), "invalid_operator_reservations")
    for row in db.execute("SELECT id,updatedAt,payload,digest FROM dd_operator_notes"):
        require(digest(row[:-1]) == row[-1] and decode(row["payload"])["id"] == row["id"],
                "invalid_operator_note_digest")


def check_managed_limits(db, at):
    keys = {"maxValueFen", "maxIncreaseBps", "maxIncreaseFen", "maxRoomIncreaseFen", "maxAccountIncreaseFen"}
    for expected, row in enumerate(db.execute("SELECT * FROM td_managed_limits ORDER BY revision"), 1):
        revision, actor, saved, policy, raw, checksum = row
        require(revision == expected and actor and timestamp(saved) and saved <= at and fingerprint(policy)
                and digest([COMPANY, *row[:-1]]) == checksum, "invalid_managed_limits")
        limits = decode(raw)
        require(isinstance(limits, dict) and limits.keys() <= {"budgetFen", "bidFen"}, "invalid_limit_fields")
        for rule in limits.values():
            require(isinstance(rule, dict) and rule and rule.keys() <= keys and all(
                type(value) is int and 0 < value <= (10000 if key == "maxIncreaseBps" else 7_036_874_417_766_399)
                for key, value in rule.items()), "invalid_limit_amount")


def check_columns(db, table, columns, primary, rowid=False):
    fields = [tuple(row[1:3]) for row in db.execute("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid", (table,))]
    expected = [(name, "INTEGER" if kind == "i" else "TEXT") for name, kind in
                (field.split(":") for field in columns.split())]
    keys = {name: i for i, name in enumerate(primary.split(), 1)}
    require(fields == expected and one(db, """SELECT count(*) FROM pragma_table_list WHERE schema='main'
            AND name=? AND type='table' AND wr=? AND strict=1""", (table, int(not rowid))) == 1 and all(
        pk == keys.get(name, 0) and not hidden for name, pk, hidden in
        db.execute("SELECT name,pk,hidden FROM pragma_table_xinfo(?)", (table,))), "invalid_operational_schema")


def check_operational_extensions(db, tables):
    if "td_center_detail_peaks" not in tables:
        require(not db.execute("""SELECT 1 FROM td_center_account WHERE json_type(data,'$.detailPeaks')='object'
            AND json_type(data,'$.detailPeaks.amounts') IS NULL LIMIT 1""").fetchone(), "missing_detail_peaks")
    if "td_center_detail_peaks" in tables:
        check_columns(db, "td_center_detail_peaks", "accountId:t day:t at:i amounts:t", "accountId")
        require(not db.execute("""SELECT 1 FROM td_center_account a LEFT JOIN td_center_detail_peaks p USING(accountId)
            WHERE p.accountId IS NULL AND json_type(a.data,'$.detailPeaks')='object'
            AND json_type(a.data,'$.detailPeaks.amounts') IS NULL LIMIT 1""").fetchone(), "missing_detail_peaks")
        for day, saved, amounts, raw in db.execute("""SELECT p.day,p.at,p.amounts,a.data FROM td_center_detail_peaks p
                LEFT JOIN td_center_account a USING(accountId)"""):
            peaks = decode(raw).get("detailPeaks") if raw else None
            values = decode(amounts)
            require(isinstance(peaks, dict) and "amounts" not in peaks and peaks.get("day") == day
                    and timestamp(saved) and timestamp(peaks.get("at")) and saved <= peaks["at"]
                    and all(day == time.strftime("%Y-%m-%d", time.gmtime(at // 1000 + 8 * 3600))
                            for at in (saved, peaks["at"]))
                    and isinstance(values, dict) and all(type(n) is int and 0 < n <= 9007199254740991
                                                        for n in values.values()), "invalid_detail_peaks")
    if "td_safety_block_version" in tables:
        check_columns(db, "td_safety_block_version", "accountId:t eventId:t version:i batchId:t", "accountId", True)
        require("td_safety_block" in tables and not db.execute("""SELECT 1 FROM td_safety_block b
            LEFT JOIN td_safety_block_version v USING(accountId) WHERE v.accountId IS NULL LIMIT 1""").fetchone(),
            "missing_safety_event")
        for account, event, version, batch in db.execute("SELECT * FROM td_safety_block_version"):
            require(account and re.fullmatch("[a-f0-9]{32}", event) and version > 0 and
                    (batch is None or re.fullmatch("[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}",
                                                   batch)), "invalid_safety_event")
    if "td_control_attribution" in tables:
        check_columns(db, "td_control_attribution", "requestId:t step:i attribution:t evidence:t", "requestId step")
        require("td_control_step" in tables, "incomplete_control_attribution")
        for request, step, kind, raw, state in db.execute("""SELECT a.*,s.state FROM td_control_attribution a
                LEFT JOIN td_control_step s USING(requestId,step)"""):
            proof = decode(raw)
            require(state and kind in ("unknown", "manual", "official") and isinstance(proof, dict)
                    and proof.get("attribution", "unknown") == kind and proof.get("requestId", request) == request
                    and proof.get("step", step) == step and (kind != "official" or state == "verified"
                    and proof.get("platform", {}).get("accepted") is True), "invalid_control_attribution")


def check_steps(db, at):
    check_columns(db, "td_control_step", """requestId:t step:i state:t approvalDigest:t dispatchedAt:i
        gatewayCreatedAt:i gatewayUpdatedAt:i gatewaySentAt:i rejectionConfirmed:i observedAt:i observed:t""",
        "requestId step")
    for row in db.execute("""SELECT s.*,r.deviceId,r.createdAt,r.expiresAt,r.plan FROM td_control_step s
                              LEFT JOIN td_control_receipt r ON r.requestId=s.requestId"""):
        request, step, state, approval, sent, created, updated, submitted, rejected, observed, _, device, start, end, raw = row
        require(raw and step in (1, 2) and rejected in (0, 1) and state in (
            "prepared", "pending", "verified", "cancelled", "rejected", "unknown", "unused"), "invalid_control_step")
        if approval is not None:
            plan = decode(raw)
            parent = plan["before"]["projectId"] if plan.get("parentRequired") else None
            require(approval == digest([request, device, start, end, raw, parent]), "invalid_step_approval")
        if state in ("prepared", "unused"):
            require(sent is None and created is None and submitted is None and not rejected, "invalid_unused_step")
            continue
        require(timestamp(sent) and start <= sent <= at and (observed is None or timestamp(observed) and observed <= at),
                "invalid_dispatch_time")
        if created is not None or updated is not None or submitted is not None:
            require(timestamp(created) and timestamp(updated) and sent <= created <= updated <= at and
                    (submitted is None or timestamp(submitted) and created <= submitted <= updated),
                    "invalid_gateway_time")
        if state == "cancelled":
            require(approval and submitted is None and created is not None, "invalid_cancellation")
        require(not rejected or state == "rejected" and submitted is not None and approval, "invalid_rejection")


def check_trials(db, at):
    check_columns(db, "td_cold_trial", """trialId:t deviceId:t roomId:t accountId:t createdAt:i expiresAt:i stopAt:i
        requestId:t pauseRequestId:t plan:t configuration:t sample:t startRoomFen:i startSpendFen:i lastSpendFen:i
        state:t reason:t observedAt:i enabled:i""", "trialId", True)
    for trial, device, room, account, start, end, stop, request, pause, raw, config, sample, base, first, last, state, _, observed, enabled in db.execute(
            "SELECT * FROM td_cold_trial"):
        require(trial and device and valid_room_id(room) and valid_room_id(account) and
                timestamp(start) and start <= at and start < stop < end and timestamp(end) and
                all(map(metric, (base, first, last))) and first <= last and enabled in (0, 1, None) and
                state in ("opening", "running", "stopping", "pending", "stopped", "failed", "manual") and
                (observed is None or timestamp(observed) and observed <= at), "invalid_cold_trial")
        plan = decode(raw)
        guard = plan.get("guard", {})
        require(guard.get("grantId") == trial and guard.get("createdAt") == start and guard.get("expiresAt") == end
                and guard.get("roomId") == room and plan["identity"]["accountId"] == account
                and 0 < guard["budgetFen"] <= guard["limitFen"] and plan["target"]["enabled"] is True
                and plan["source"] == "trial" and isinstance(decode(sample), dict), "invalid_trial_binding")


def check_experiments(db, tables, at):
    names = {"td_growth_cluster", "td_growth_assignment"}
    if not names & tables and "td_growth_design" not in tables:
        return
    require(names <= tables, "incomplete_growth_experiment")
    check_columns(db, "td_growth_cluster", "company:t accountId:t clusterId:t arm:t", "company accountId")
    check_columns(db, "td_growth_assignment", """company:t roomId:t startedAt:i assignedAt:i accountIds:t
        targetCostFen:i targetOrders:i policyVersion:t phase:t arm:t""", "company roomId")
    groups, membership = {}, {}
    for company, account, cluster, arm in db.execute("SELECT * FROM td_growth_cluster"):
        require(company == COMPANY and valid_room_id(account) and cluster and arm in ("control", "assisted")
                and groups.setdefault(cluster, arm) == arm, "invalid_growth_cluster")
        membership[account] = (cluster, arm)
    for company, room, start, assigned, raw, cost, amount, version, phase, arm in db.execute(
            "SELECT * FROM td_growth_assignment"):
        accounts = decode(raw)
        require(company == COMPANY and valid_room_id(room) and timestamp(start) and start <= assigned <= at
                and cost > 0 and amount > 0 and metric(cost * amount) and fingerprint(version) and phase in ("aa", "ab")
                and isinstance(accounts, list) and accounts and all(map(valid_room_id, accounts))
                and accounts == sorted(set(accounts)), "invalid_growth_assignment")
        require(all(account in membership and membership[account][1] == arm for account in accounts)
                and len({membership[account][0] for account in accounts}) == 1, "invalid_assignment_group")
    if "td_growth_design" in tables:
        check_columns(db, "td_growth_design", "company:t roomId:t batchId:t cutoffAt:i clusterId:t", "company roomId")
        day, zone = 86_400_000, 8 * 3_600_000
        for batch, cutoff, cluster, assigned, arm in db.execute("""SELECT d.batchId,d.cutoffAt,d.clusterId,a.assignedAt,a.arm
                FROM td_growth_design d LEFT JOIN td_growth_assignment a USING(company,roomId)"""):
            require(timestamp(assigned) and cluster and groups.setdefault(cluster, arm) == arm, "invalid_growth_design")
            monday = ((assigned + zone) // day + 3) // 7 * 7 - 3
            require(batch == time.strftime("%Y-%m-%d", time.gmtime(monday * 86400))
                    and cutoff == (monday + 8) * day - zone, "invalid_growth_batch")


def check_closures(db, tables, at):
    names = {"dd_ad_closure", "dd_ad_closure_sample"}
    if not names & tables:
        return
    require(names <= tables, "incomplete_ad_closure")
    check_columns(db, "dd_ad_closure", "roomId:t endedAt:i at:i nextAt:i payload:t", "roomId")
    check_columns(db, "dd_ad_closure_sample", "roomId:t observedAt:i firstAt:i spendFen:i paid:i revision:i",
                  "roomId observedAt")
    for room, ended, seen, due, raw in db.execute("SELECT * FROM dd_ad_closure"):
        row = decode(raw)
        accounts = row.get("accountIds")
        require(valid_room_id(room) and row.get("roomId") == room and row.get("endedAt") == ended
                and row.get("at") == seen and timestamp(seen) and seen <= at and row.get("nextAt") == due
                and (due is None or timestamp(due)) and (ended is None or timestamp(ended) and ended <= seen)
                and isinstance(accounts, list) and accounts and all(map(valid_room_id, accounts))
                and accounts == sorted(set(accounts)), "invalid_ad_closure")
        require(row["binding"] == digest([COMPANY, "ad", "room", row["awemeId"], accounts,
                                          row.get("targetCostFen"), row.get("targetCount")]), "invalid_closure_binding")
    for room, observed, first, spend, paid, revision in db.execute("SELECT * FROM dd_ad_closure_sample"):
        require(timestamp(first) and first <= observed <= at and all(map(metric, (spend, paid, revision))),
                "invalid_ad_closure_sample")


def check_expert_releases(db, at):
    table = "td_expert_release"
    check_columns(db, table, "seq:i owner:t version:t published:i entries:t", "seq", rowid=True)
    previous, seq = "", 0
    allowed = {"delay", "scale", "object", "cooldown", "budget", "cost", "restart", "speed"}
    for number, owner, version, published, payload in db.execute("SELECT * FROM td_expert_release ORDER BY seq"):
        require(number == seq + 1 and owner and fingerprint(version) and timestamp(published) and published <= at and
                len(payload.encode()) <= 65536, "invalid_expert_release")
        rows = decode(payload)
        require(isinstance(rows, list) and len(rows) <= 128 and
                version == digest([COMPANY, previous, owner, published, rows]), "invalid_expert_digest")
        seen = set()
        for row in rows:
            require(isinstance(row, dict) and isinstance(row.get("entry"), dict) and isinstance(row.get("ids"), list)
                    and row["ids"] and len(set(row["ids"])) == len(row["ids"]), "invalid_expert_source")
            entry = row["entry"]
            require(set(entry) == {"id", "checks", "stage", "condition", "level"} and
                    re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", entry["id"]) and
                    entry["id"] not in seen and entry["level"] in ("check", "risk") and
                    entry["stage"] in ("any", "opening", "steady", "late") and
                    entry["condition"] in ("any", "zero", "positive") and isinstance(entry["checks"], list) and
                    1 <= len(entry["checks"]) <= 3 and len(set(entry["checks"])) == len(entry["checks"]) and
                    set(entry["checks"]) <= allowed, "invalid_expert_entry")
            if entry["level"] == "risk":
                require(set(row) == {"entry", "ids", "roomId", "marker"} and row["marker"] and valid_room_id(row["roomId"]),
                        "invalid_expert_risk")
            else:
                require(set(row) == {"entry", "ids"}, "invalid_expert_check")
            seen.add(entry["id"])
        previous, seq = version, number


def table_counts(db, at):
    tables = {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    require(CORE <= tables <= CORE | SELECTION | SAFETY | OPTIONAL | OPERATOR_EVIDENCE | AGENT_TABLES | DECISIONS,
            "unknown_or_incomplete_schema")
    require(not one(db, "SELECT count(*) FROM sqlite_schema WHERE type IN ('trigger','view')"), "unexpected_schema_object")
    require(not tables & SELECTION or SELECTION <= tables, "incomplete_selection")
    require(not tables & AGENT_TABLES or AGENT_TABLES <= tables, "incomplete_agent_tables")
    require(not tables & OPERATOR_EVIDENCE or
            OPERATOR_EVIDENCE | {"td_knowledge_rooms", "td_knowledge_stages"} <= tables,
            "incomplete_operator_evidence")
    require(not tables & SAFETY or SAFETY | {"td_managed_lease"} <= tables, "incomplete_safety")
    check_experience(db, tables)
    if "dd_detached_ad_peaks" in tables:
        check_detached_ad_peaks(db)
    if "dd_knowledge_retained" in tables:
        require("dd_ad_archive" in tables, "incomplete_ad_archive")
        check_retained(db)
    check_operational_extensions(db, tables)
    if "td_control_step" in tables:
        check_steps(db, at)
    if "td_cold_trial" in tables:
        check_trials(db, at)
    check_experiments(db, tables, at)
    if "td_expert_release" in tables:
        check_expert_releases(db, at)
    check_closures(db, tables, at)
    if "td_managed_limits" in tables:
        check_managed_limits(db, at)
    if tables & DECISIONS:
        check_decisions(db, tables, at)
    if "td_learning_secret" in tables:
        require(one(db, "SELECT count(*) FROM td_learning_secret WHERE id=1 AND length(secret)=32") == 1,
                "invalid_learning_state")
    return {name: one(db, f'SELECT count(*) FROM "{name}"') for name in sorted(tables)}


def verify_backups(db, root, files, snapshot_at):
    registered = set()
    latest = None
    historical_errors = 0
    for row in db.execute("SELECT at,verifiedAt,digest,failed,stamp FROM td_maintenance_backup ORDER BY at"):
        at, verified, sha, failed, stamp = row
        require(at > 0 and failed in (0, 1), "invalid_backup_registration")
        require(snapshot_at is None or at < snapshot_at, "backup_time_order")
        name = f"orgalpha-{at}-{sha}.sqlite"
        if sha is None:
            require(failed and verified is None and stamp is None, "invalid_backup_registration")
        else:
            require(BACKUP.fullmatch(name) and stamp and (verified is None or verified >= at),
                    "invalid_backup_registration")
        if failed or verified is None:
            require(snapshot_at is not None, "invalid_backup_registration")
            historical_errors += 1
            continue
        path = root / "backups" / name
        if snapshot_at is None:
            require(files.get(path) == sha, "missing_or_changed_backup")
        registered.add(path)
        latest = at
    if snapshot_at is None:
        require({p for p in files if p.parent == root / "backups"} == registered, "unregistered_backup")
    return {"registered": len(registered), "latestAt": latest, "historyChecked": snapshot_at is None,
            "historicalErrors": historical_errors}


def account_ids(values):
    require(isinstance(values, list) and all(isinstance(v, str) and re.fullmatch(r"[1-9][0-9]{0,31}", v)
            for v in values) and len(values) == len(set(values)), "invalid_account_list")
    return set(values)


def check_accounts(db, tables, config, expected, verified_at):
    devices = config["devices"]
    fixed = "collectionAccountIds" in config
    configured = account_ids(config["collectionAccountIds"]) if fixed else set()
    for device in devices:
        ids = account_ids(device["accountIds"])
        if fixed:
            continue
        expires = device["expiresAt"]
        require(type(expires) is int and 0 < expires <= 8_640_000_000_000_000, "invalid_device_expiry")
        if expires > verified_at:
            configured.update(ids)
    actual = account_ids([row[0] for row in db.execute("SELECT accountId FROM td_center_account")])
    require(configured == actual and (expected is None or len(actual) == expected), "account_scope_mismatch")
    selected, manual_by_account = {}, {}
    if "td_selection" in tables:
        for handle, enabled, raw, current in db.execute("""
            SELECT s.awemeId, s.enabled, s.accountIds, (SELECT current FROM td_selection_audit
                WHERE awemeId=s.awemeId ORDER BY version DESC LIMIT 1)
            FROM td_selection AS s"""):
            ordered = decode(raw)
            ids = account_ids(ordered)
            require(handle and enabled in (0, 1) and ids, "invalid_selection")
            audit = decode(current) if current is not None else {}
            require(isinstance(audit, dict), "invalid_selection")
            manual = account_ids(audit.get("manualAccountIds", []))
            if "manualAccountIds" in audit:
                require(audit.get("awemeId") == handle and audit.get("enabled") is bool(enabled) and
                        audit.get("accountIds") == ordered and manual <= ids, "invalid_manual_selection")
            if not enabled:
                continue
            require(ids <= actual, "selected_account_out_of_scope")
            selected[handle] = ids
            for account in manual:
                manual_by_account.setdefault(account, set()).add(handle)
    return selected, manual_by_account, {
        "accounts": len(actual), "devices": len(devices), "enabledSelections": len(selected),
        "links": sum(map(len, selected.values())), "selectedAccounts": len(set().union(*selected.values())),
        "mappedSelections": len(selected.keys() & config.get("orderNames", {}).keys()),
    }


def rechecking(room, at):
    last_live = room.get("lastLiveAt")
    if last_live is None or room.get("endedAt"):
        return False
    require(type(last_live) is int and 0 < last_live <= at and room["roomId"], "invalid_room_record")
    return at - last_live < FRESH_MS


def room_state(db, selected, manual_by_account, at):
    seen, preparing, unconfirmed = {}, set(), set()
    probes, newest = {}, None
    revisions = dict(db.execute("SELECT accountId,changedAt FROM td_selection_account")) if selected else {}
    day = time.strftime("%Y-%m-%d", time.gmtime(at // 1000 + 8 * 3600))
    for account, data in db.execute("SELECT accountId,data FROM td_center_account"):
        record = decode(data)
        rooms, handles = record["rooms"], record["awemes"]
        changed = revisions.get(account)
        stamp = re.fullmatch(r"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/([0-9]+)", rooms.get("selection") or "")
        if (selected and stamp and changed is not None and stamp[2] == str(changed) and
                rooms.get("day") == day and not rooms.get("failures") and not rooms.get("limited") and
                rooms.get("at") == rooms.get("checkedAt") and changed <= rooms.get("at", 0) and
                at - FRESH_MS < rooms.get("at", 0) <= at and not handles.get("failures") and
                not handles.get("limited") and at - 30 * 60_000 < handles.get("at", 0) <= at and
                isinstance(handles.get("rows"), list) and isinstance(rooms.get("rows"), list)):
            # 同号各户独立核实，不混用不同中心进程的回执。
            recent, covered = probes.setdefault(stamp[1], (0, set()))
            probes[stamp[1]] = max(recent, rooms["at"]), covered
            manual = manual_by_account.get(account, ())
            failed = rooms.get("failedManualAwemeIds", [])
            require(isinstance(failed, list) and all(handle in manual for handle in failed), "invalid_manual_probe")
            covered.update((account, handle) for handle in manual)
            for handle in handles["rows"]:
                if account in selected.get(handle["awemeId"], ()):
                    covered.add((account, handle["awemeId"]))
            covered.difference_update((account, handle) for handle in failed)
        prior = rooms.get("priorReports", [])
        require(isinstance(prior, list), "invalid_room_record")
        for room in prior:
            if rechecking(room, at) and (selected is None or account in selected.get(room["awemeId"], ())):
                unconfirmed.add(room["roomId"])
                newest = max(newest or 0, room["lastLiveAt"])
        for room in rooms["rows"]:
            rid, status, observed = room["roomId"], room["status"], room["observedAt"]
            require(status in ("LIVING", "PAUSE", "PREPARING", "END") and rid and
                    type(observed) is int and 0 < observed <= at, "invalid_room_record")
            newest = max(newest or 0, observed)
            in_scope = selected is None or account in selected.get(room["awemeId"], ())
            if status == "PREPARING" and in_scope and at - observed <= FRESH_MS:
                preparing.add(rid)
            if status == "END" and in_scope and rechecking(room, at):
                unconfirmed.add(rid)
            if status not in ("LIVING", "PAUSE"):
                continue
            require(room.get("endedAt") is None, "conflicting_room_status")
            last, tracked = seen.get(rid, (0, False))
            seen[rid] = max(last, observed), in_scope or tracked
    active = historical = 0
    for rid, (observed, in_scope) in seen.items():
        if at - observed <= FRESH_MS:
            active += 1
            unconfirmed.discard(rid)
        elif in_scope:
            unconfirmed.add(rid)
        elif rid not in unconfirmed:
            historical += 1
    latest = max((stamp for stamp, _ in probes.values()), default=None)
    current = [ids for stamp, ids in probes.values() if stamp == latest]
    coverage = len(current[0]) if len(current) == 1 else 0
    return {"recentLiveOrPaused": active, "selectedUnconfirmed": len(unconfirmed), "preparing": len(preparing),
            "missingSelectionEvidence": sum(map(len, (selected or {}).values())) - coverage,
            "historicalUnselected": historical, "lastObservationAt": newest}


def check_archives(db, tables):
    statuses = dict(db.execute("SELECT status,count(*) FROM td_settlement GROUP BY status"))
    require(statuses.keys() <= {"verified", "pending", "checking"}, "unknown_settlement_status")
    verified = statuses.get("verified", 0)
    active = one(db, "SELECT count(*) FROM td_session_archive WHERE active=1")
    require(active == one(db, "SELECT count(*) FROM td_settlement WHERE seal IS NOT NULL"), "archive_count_mismatch")
    rows = db.execute("""
        SELECT a.*, s.stamp, s.status FROM td_session_archive a JOIN td_settlement s
          USING (roomId,awemeId,anchorId,accountIds,startedAt,endedAt,observedAt,ordersAt,sessionSpendFen,orderCount,seal)
        WHERE a.active=1
    """)
    checked = confirmed = 0
    for row in rows:
        ids = decode(row["accountIds"])
        require(account_ids(ids) and ids == sorted(ids), "invalid_archive_accounts")
        marker = digest(["td-session-archive-v1", row["roomId"], row["awemeId"], row["anchorId"],
                         row["startedAt"], row["endedAt"], ids, row["stamp"]])
        seal = digest([marker, row["observedAt"], row["ordersAt"], row["sessionSpendFen"], row["orderCount"]])
        require(marker == row["marker"] and seal == row["seal"] and
                0 < row["startedAt"] < row["endedAt"] <= min(row["observedAt"], row["ordersAt"]) and
                min(row["sessionSpendFen"], row["orderCount"]) >= 0, "invalid_archive_evidence")
        checked += 1
        confirmed += row["status"] == "verified"
    require(checked == active and confirmed == verified, "archive_settlement_mismatch")
    if "td_settlement_scope" in tables:
        for raw, original, requested, pending in db.execute("""
            SELECT x.accountIds,s.accountIds,x.requestedAt,s.requestedAt FROM td_settlement_scope x
            JOIN td_settlement s USING(roomId)"""):
            require(requested == pending and account_ids(decode(original)) <= account_ids(decode(raw)),
                    "invalid_settlement_scope")
    return {"confirmed": confirmed, "rechecking": checked - confirmed,
            "pending": statuses.get("pending", 0), "checking": statuses.get("checking", 0),
            "requested": one(db, "SELECT count(*) FROM td_settlement WHERE requestedAt IS NOT NULL"),
            "latestOrderAt": one(db, "SELECT max(ordersAt) FROM td_settlement WHERE status='verified'")}


def risk_counts(db, tables, at):
    def count(name, where, *args):
        return one(db, f"SELECT count(*) FROM {name} WHERE {where}", args) if name in tables else 0

    return {
        "unresolvedReceipts": count("td_control_receipt", "state NOT IN ('verified','unchanged','skipped','revoked','expired')"),
        "unreleasedLeases": count("td_managed_lease", "leaseUntil IS NOT NULL"),
        "coldTrials": count("td_cold_trial", "state IN ('opening','running','stopping','pending')"),
        "safetyGrants": count("td_safety_grant", "status NOT IN ('verified','unchanged','skipped','revoked','expired')"),
        "safetyPolicies": count("td_safety_policy", "expiresAt>?", at),
        "safetyFlights": tables.get("td_safety_flight", 0),
        "safetyChecks": count("td_safety_object_check", """ended!=1 OR checkedAt IS NULL OR EXISTS
            (SELECT 1 FROM json_each(results) WHERE json_extract(value,'$.status') IS NOT 'paused')"""),
        "safetyBlocks": count("td_safety_block", "detail IN ('checking','pending')"),
        "undeliveredSpi": count("orgalpha_spi_inbox", "completed_at IS NULL"),
        "criticalAlerts": count("td_maintenance_alert", """resolvedAt IS NULL AND code IN
            ('collection_stalled','backup_failed','ocean_expired','disk_low','memory_high','resources_failed')"""),
    }


def creation_state(root, records):
    folder = root / "creation"
    if folder not in records:
        return {"present": False}
    result = {"present": True}
    book = folder / "closed-ad-book.sqlite3"
    if book not in records:
        return result
    with database(book, records[book]) as db:
        result["claims"] = one(db, "SELECT count(*) FROM td_creation_claim")
        result["operations"] = one(db, "SELECT count(*) FROM closed_ad_operations")
        has_partial = one(db, "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='closed_ad_project_only'")
        project_only = ("EXISTS (SELECT 1 FROM closed_ad_project_only WHERE operation_seq=o.seq)"
                        if has_partial else "0")
        result["unfinished"] = one(db, f"""SELECT count(*) FROM closed_ad_operations o
            WHERE cleaned_at IS NULL AND ((verified_at IS NULL AND NOT {project_only})
            OR purpose='test' OR cleanup_requested_at IS NOT NULL)""")
        result["uncertainLayers"] = one(db, """SELECT count(*) FROM closed_ad_layers
            WHERE create_status='submitting' OR delete_status IN ('submitting','accepted')
            OR (object_id IS NOT NULL AND delete_status!='verified' AND read_status IS NOT 'disabled')""")
    return result


def verify(args):
    snapshot = args.snapshot
    path = (snapshot or args.directory).absolute()
    root = path.parent if snapshot else path
    source = path if snapshot else root / DATABASE
    config_file = args.config.absolute()
    require(path.resolve(strict=True) == path and config_file.resolve(strict=True) == config_file,
            "noncanonical_path")
    owner = root.lstat().st_uid
    require(os.geteuid() in (0, owner), "unexpected_state_owner")
    private_dir(root, owner)
    config_info = private_file(config_file, {0, owner}, (0o400, 0o600))
    require(0 < config_info.st_size <= 512 * 1024, "invalid_config_size")
    with checked_file(config_file, config_info) as stream:
        raw = stream.read(config_info.st_size + 1)
        require(len(raw) == config_info.st_size, "input_changed")
    config = decode(raw)
    snapshot_at = None
    if snapshot:
        match = BACKUP.fullmatch(source.name)
        require(match, "invalid_snapshot_name")
        snapshot_at = int(match[1])
        records = {source: private_file(source, {owner}, (0o600,))}
    else:
        records = inventory(root, owner)
    files, state_hash = hash_inventory(root, records)
    if snapshot:
        require(files[source] == match[2], "snapshot_digest_mismatch")

    with database(source, records[source]) as db:
        checked_at = snapshot_at or time.time_ns() // 1_000_000
        tables = table_counts(db, checked_at)
        backups = verify_backups(db, root, files, snapshot_at)
        verified_at = one(db, "SELECT max(verifiedAt) FROM td_center_directory")
        at = snapshot_at or max(verified_at or 0, one(db, "SELECT max(json_extract(data,'$.rooms.at')) FROM td_center_account") or 0)
        require(at <= time.time_ns() // 1_000_000, "future_snapshot_or_directory")
        if "collectionAccountIds" not in config and config["devices"]:
            require(verified_at is not None and 0 < verified_at <= at, "invalid_directory_time")
        selected, manual_by_account, scope = check_accounts(db, tables, config, args.expect_accounts, verified_at)
        checked_at = snapshot_at or time.time_ns() // 1_000_000
        rooms = room_state(db, selected if "td_selection" in tables else None, manual_by_account, checked_at)
        archive = check_archives(db, tables)
        risks = risk_counts(db, tables, at)
        open_alerts = one(db, "SELECT count(*) FROM td_maintenance_alert WHERE resolvedAt IS NULL")
        creation_receipts = one(db, "SELECT count(*) FROM td_control_receipt WHERE owner GLOB 'creation:*'")

    creation = {"present": None} if snapshot else creation_state(root, records)
    if creation["present"] or creation_receipts or config.get("creationGrants"):
        risks["creationReviewRequired"] = 1
    for key in ("recentLiveOrPaused", "selectedUnconfirmed", "preparing", "missingSelectionEvidence"):
        risks[key] = rooms[key]
    risks["settlementInProgress"] = archive["checking"]
    if archive["rechecking"]:
        risks["sealedSettlementRecheck"] = archive["rechecking"]
    if backups["historicalErrors"]:
        risks["backupHistoryErrors"] = backups["historicalErrors"]
    risks["unverifiedDirectory"] = int(not verified_at or not scope["accounts"] or not 0 <= at - verified_at <= FRESH_MS)
    if not snapshot:
        now = time.time_ns() // 1_000_000
        risks["staleDirectory"] = int(not verified_at or not 0 <= now - verified_at < FRESH_MS)
        risks["missingBackup"] = int(not backups["registered"])
        risks["staleBackup"] = int(bool(backups["latestAt"]) and not 0 <= now - backups["latestAt"] <= 370 * 60_000)
    after = {source: source.lstat()} if snapshot else inventory(root, owner)
    require(records.keys() == after.keys() and all(identity(info) == identity(after[p]) for p, info in records.items())
            and identity(config_file.lstat()) == identity(config_info), "input_changed")
    blockers = sorted(key for key, count in risks.items() if count)
    return {
        "ok": not args.require_idle or not blockers,
        "mode": "snapshot" if snapshot else "directory", "idleChecked": args.require_idle,
        "safeToSwitch": not snapshot and args.require_idle and not blockers,
        "snapshotAt": snapshot_at, "directoryVerifiedAt": verified_at, "openAlerts": open_alerts,
        "databaseSha256": files[source], "stateSha256": None if snapshot else state_hash,
        "configSha256": hashlib.sha256(raw).hexdigest(), "files": len(files), "tables": tables,
        "backups": backups, "scope": scope, "rooms": rooms, "settlement": archive,
        "creation": creation, "risks": risks, "idleBlockers": blockers,
    }


def main():
    parser = argparse.ArgumentParser(description="只读核验企业甲中心停服目录或独立备份，输出脱敏 JSON。", allow_abbrev=False)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--directory", type=Path, help="停服后完整的中心状态目录")
    source.add_argument("--snapshot", type=Path, help="保留原文件名的单份自动备份，仅校验快照时点")
    parser.add_argument("--config", required=True, type=Path, help="中心私有配置文件")
    parser.add_argument("--expect-accounts", type=int, help="预期采集户数")
    parser.add_argument("--require-idle", action="store_true", help="存在在播、未决操作或待核风险时返回非零")
    args = parser.parse_args()
    try:
        report = verify(args)
    except InvalidState as error:
        report = {"ok": False, "safeToSwitch": False, "error": str(error)}
    except sqlite3.Error as error:
        report = {"ok": False, "safeToSwitch": False, "error": getattr(error, "sqlite_errorname", "sqlite_error")}
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        report = {"ok": False, "safeToSwitch": False, "error": "invalid_or_unreadable_input"}
    print(json.dumps(report, sort_keys=True, separators=(",", ":")))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
