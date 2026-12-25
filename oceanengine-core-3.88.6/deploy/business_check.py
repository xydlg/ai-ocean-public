"""只核对本机报表、飞书交接与企业乙 AI 健康记录。"""
import argparse
from collections import Counter
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys


ZONE = timezone(timedelta(hours=8))
DAY = timedelta(days=1)
BUSINESSES = ("orgalpha", "orgbravo")
TOPICS = ("STD_MATERIAL_DATA", "MATERIAL_DATA")
COMPLETE = ("ready", "empty")
ERRORS = (OSError, sqlite3.Error, LookupError, TypeError, ValueError, AttributeError, OverflowError, RecursionError)


def require(condition):
    if not condition:
        raise ValueError()


def count(number):
    require(type(number) is int and 0 <= number < 2**53)
    return number


def stamp(value):
    parsed = datetime.fromisoformat(value)
    require(parsed.tzinfo is not None)
    return parsed.astimezone(ZONE)


def read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 64 << 20)
        data = stream.read(info.st_size + 1)
        require(len(data) == info.st_size)
        return json.loads(data)


def evidence(path):
    try:
        data = read(path)
        require(isinstance(data, dict))
        return data
    except ERRORS:
        return None


def digest(value, separators):
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=separators)
    return hashlib.sha256(raw.encode()).hexdigest()


def snapshot_version(db):
    def version(path):
        try:
            info = path.lstat()
        except FileNotFoundError:
            return None
        require(stat.S_ISREG(info.st_mode))
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns

    main = version(db)
    require(main)
    # immutable 忽略未合并的事务。遇到活动日志，留待下一次核验。
    for suffix in ("-wal", "-journal"):
        log = version(db.with_name(db.name + suffix))
        require(not log or not log[2])
    return main


def roster(conn, path, business, key):
    entries = read(path)
    ids = {row["id"] for row in entries}
    require(len(ids) == len(entries) <= 1000)
    if business == "orgalpha":
        try:
            exclusions = read(path.with_suffix(".exclusions.json"))
        except FileNotFoundError:
            exclusions = []
        seen = set()
        for row in exclusions:
            account = row["id"]
            require(row.keys() == {"id", "effectiveFrom"} and account not in seen)
            require(re.fullmatch("[1-9][0-9]{0,19}", account))
            seen.add(account)
            effective = date.fromisoformat(row["effectiveFrom"]).isoformat()
            require(effective == row["effectiveFrom"])
            if effective <= key:
                ids.discard(account)
    else:
        changes = conn.execute("""SELECT account_id, name IS NOT NULL FROM orgbravo_roster_changes
            WHERE effective_from <= ? ORDER BY effective_from, version""", (key,))
        for account, present in changes:
            (ids.add if present else ids.discard)(account)
    require(0 < len(ids) <= 1000 and all(re.fullmatch("[1-9][0-9]{0,19}", account) for account in ids))
    return ids


def complete(item):
    rows = item["rows"]
    return (item["status"] in COMPLETE and not item.get("pending") and not item.get("lastAttempt")
            and isinstance(rows, list) and count(item["rowCount"]) == len(rows)
            and (item["status"] != "empty" or not rows)
            and all(isinstance(row, list) and len(row) == len(item["columns"]) for row in rows))


def fresh(item, start, now):
    saved = stamp(item["updatedAt"])
    started = stamp(item.get("_collectionStartedAt", item["updatedAt"]))
    return start <= started <= now and started.replace(microsecond=0) <= saved <= now


def editions(report, ids):
    rows = {row[1]: row for row in report["rows"]}
    require(len(rows) == len(report["rows"]) and rows.keys() == ids)
    active = set()
    for edition, topic in (("marketing", "BASIC_DATA"), ("standard", "STD_BASIC_DATA")):
        part = report["editionReports"][edition]
        require(part["dataTopic"] == topic and part["errors"] == {} and part["accounts"].keys() == ids)
        measured = {k: v for k, v in part["accounts"].items() if v is not None}
        active.update(measured)
        for index, key in enumerate(("spendFen", "impressions", "clicks", "conversions")):
            require(sum(count(v[index]) for v in measured.values()) == count(part["totals"][key]))
    require(all(row[6] == ("已取得" if k in active else "平台当日无记录") for k, row in rows.items()))
    marketing = report["editionReports"]["marketing"]
    for k in active:
        values = marketing["accounts"][k] or [0, 0, 0, 0]
        require(rows[k][2:6] == [values[0] / 100, *values[1:]])
    totals = marketing["totals"]
    require(report["summary"]["spend"] == totals["spendFen"] / 100)
    require(all(report["summary"][k] == totals[k] for k in ("impressions", "clicks", "conversions")))
    return active


def check_materials(item, ids, business, key, out):
    require((item["business"], item["date"]) == (business, key))
    require(count(item["accountCount"]) == count(item["collectedAccounts"]) == len(ids))
    accounts, topics = {}, {}
    for collection, dest in (("accountStatus", accounts), ("topicStatus", topics)):
        for entry in item[collection]:
            n = count(entry["rowCount"])
            index = entry["id"] if dest is accounts else (entry["id"], entry["topic"])
            require(index not in dest and entry["status"] == ("ready" if n else "empty"))
            dest[index] = n
    require(accounts.keys() == ids and topics.keys() == {(k, t) for k in ids for t in TOPICS})
    require(all(accounts[k] == sum(topics[k, t] for t in TOPICS) for k in ids))
    require(sum(accounts.values()) == count(item["rawCount"]) >= len(item["rows"]))
    out.update(material_accounts=len(accounts), topics=len(topics), materials=len(item["rows"]))
    require(item["paymentDimension"] == "image_mode" and item["columns"][-4:] ==
            ["付费次数（game_pay_count）", "素材类型", "标题归因付费次数", "未分类归因付费次数"])
    modes, owners = Counter(), Counter()
    for row in item["rows"]:
        require(row[0] == key)
        if business == "orgalpha":
            members = row[3].split("、")
            require(set(members) <= ids and len(set(members)) == len(members))
            owners.update(members)
        else:
            require((row[2], row[9]) in topics)
            owners[row[2], row[9]] += 1
        video, mode, title, other = row[-4:]
        category = "video" if mode in ("竖版视频", "横版视频") else "title" if mode == "标题" else "other"
        modes[category] += 1
        for name, value in (("video", video), ("title", title), ("other", other)):
            if value is not None:
                require(category == name)
                count(value)
    out.update(video=modes["video"], title=modes["title"], other=modes["other"])
    if business == "orgalpha":
        require(all(max(topics[k, t] for t in TOPICS) <= owners[k] <= accounts[k] for k in ids))
    else:
        require(all(owners[k] == n for k, n in topics.items()))
    return not item["rows"] or modes["video"] + modes["title"] > 0


def signed(item):
    note = item.get("note", "")
    values = [item["columns"], item["rows"]]
    if item["business"] == "orgalpha":
        values.extend([item["status"], note, item["provisional"]])
    elif "ordersAsOf" in item:
        values.append(note)
    content = digest(values, (",", ":"))
    require(content == item["contentHash"])
    if item["provisional"]:
        note = "当日数据，尚未结束。" + note
    return digest([content, item["status"], note], None)


def delivery(item, receipt, report, detail, start, now):
    require(item["status"] == detail["status"] == receipt["status"])
    require(item.get("collectionStartedAt") == report.get("_collectionStartedAt"))
    require(count(receipt["rows"]) == len(item["rows"]) == len(detail["rows"]))
    require(all(re.fullmatch("[A-Za-z0-9_-]{1,160}", receipt[k]) for k in ("book", "sheet")))
    require(start <= stamp(receipt["verifiedAt"]) <= now)
    watermarks = receipt["sourceWatermarks"]
    require(item["updatedAt"] == watermarks["updatedAt"] and start <= stamp(item["updatedAt"]) <= now)
    if item["business"] == "orgalpha":
        require(item["sourceUpdatedAt"] == watermarks["sourceUpdatedAt"] == report["updatedAt"])
        fields = (4, 5, 6, 7, 11, 12, 13)
    else:
        require(item["updatedAt"] == report["updatedAt"])
        require(start <= stamp(item["ordersAsOf"]) == stamp(watermarks["ordersAsOf"]) <= now)
        fields = (*range(9), 11, 12, 13)

    def figures(rows):
        return Counter(tuple(row[i] for i in fields) for row in rows)

    require(figures(item["rows"]) == figures(detail["rows"]))


def check_day(conn, root, business, day, now, batch, receipts):
    key = day.isoformat()
    provisional = day == now.date()
    start = datetime.combine(day if provisional else day + DAY, time.min, ZONE)
    due = start + timedelta(hours=6, minutes=15)
    issues = []
    out = dict(phase="intraday" if provisional else "final", issues=issues)
    report, detail = {}, {}
    try:
        entry = conn.execute("SELECT payload FROM days WHERE business=? AND day=?", (business, key)).fetchone()
        if not entry:
            return dict(out, status="pending" if now < due else "unknown", issues=["snapshot_missing"])
        report = json.loads(entry[0])
        require((report["business"], report["date"]) == (business, key))
        detail = report if business == "orgbravo" else report["materialDetail"]
        saved = report["status"]
        out.update(saved=saved if saved in (*COMPLETE, "partial", "error") else "unknown",
                   saved_at=stamp(report["updatedAt"]).isoformat(), rows=len(detail["rows"]))
        if report.get("lastAttempt") or report.get("lastAttemptStatus") == "partial":
            partial = report.get("lastAttemptStatus") == "partial"
            issues.append("last_attempt_partial" if partial else "last_attempt_incomplete")
            latest = report.get("_lastAttemptDetails", {})
            if report.get("lastAttempt"):
                out["attempt_at"] = stamp(report["lastAttempt"]).isoformat()
            if type(latest.get("_retryable")) is bool:
                out["attempt_retryable"] = latest["_retryable"]
            if "collectedAccounts" in latest:
                out["attempt_accounts"] = count(latest["collectedAccounts"])
            if "_missingMaterialAccounts" in latest:
                out["attempt_missing"] = len(latest["_missingMaterialAccounts"])
        if conn.execute("SELECT 1 FROM pending WHERE business=? AND day=?", (business, key)).fetchone():
            issues.append("collection_pending")
        if not complete(report) or not complete(detail):
            issues.append("snapshot_incomplete")
        if not fresh(report, start, now) or not fresh(detail, start, now):
            issues.append("snapshot_stale")
        ids = roster(conn, root / "etc/ads-daily" / (business + "-accounts.json"), business, key)
        out["expected"] = len(ids)
        if business == "orgalpha":
            out["collected"] = len(report["rows"])
            active = editions(report, ids)
            standard = report["standardMaterialDetail"]
        else:
            out["collected"] = count(report["collectedAccounts"])
            if count(report["accountCount"]) != len(ids) or out["collected"] != len(ids) or report["_missingMaterialAccounts"]:
                issues.append("coverage_incomplete")
            active = ids
            standard = json.loads(conn.execute("SELECT payload FROM orgbravo_standard_days WHERE day=?", (key,)).fetchone()[0])
        if not complete(standard):
            issues.append("materials_incomplete")
        if not fresh(standard, start, now):
            issues.append("materials_stale")
        if not check_materials(standard, active, business, key, out):
            issues.append("image_mode_unclassified")
    except ERRORS:
        issues.append("source_unverified")

    try:
        receipt = receipts.get(business + ":" + key) if receipts is not None else None
        if receipts is None:
            issues.append("receipt_unverified")
        elif not receipt or receipt.get("pendingDelivery"):
            issues.append("receipt_pending")
        if receipt and receipt.get("verifiedAt"):
            out.update(receipt_at=stamp(receipt["verifiedAt"]).isoformat(), receipt_rows=count(receipt["rows"]))

        def matches(row):
            return row["business"] == business and row["date"] == key

        deferred = [r for r in batch["deferred"] if matches(r)]
        items = [r for r in batch["reports"] if matches(r)]
        if deferred:
            issues.append("batch_stale" if deferred[0]["reason"] == "stale" else "batch_deferred")
        elif not items:
            issues.append("batch_missing")
        elif receipt and not receipt.get("pendingDelivery"):
            require(len(items) == 1)
            item = items[0]
            if item.get("provisional") is not provisional:
                issues.append("batch_stale")
            elif item.get("status") == "partial":
                issues.append("batch_partial")
            elif complete(item):
                out["digest_matched"] = signed(item) == receipt["digest"]
                if out["digest_matched"]:
                    delivery(item, receipt, report, detail, start, now)
                else:
                    issues.append("receipt_mismatch")
            else:
                issues.append("batch_incomplete")
    except ERRORS:
        issues.append("delivery_unverified")

    status = "ok"
    if "last_attempt_partial" in issues or "batch_partial" in issues or out.get("saved") == "partial":
        status = "partial"
    elif any(i.endswith("_stale") for i in issues):
        status = "stale"
    elif {"image_mode_unclassified", "coverage_incomplete", "receipt_mismatch"} & set(issues):
        status = "failed"
    elif any(i.endswith("_unverified") for i in issues) or "batch_missing" in issues:
        status = "unknown"
    elif issues:
        status = "pending" if now < due or all(i.endswith("_pending") for i in issues) else "failed"
    return dict(out, status=status)


def ai_health(directory, now):
    try:
        path, = [p for p in directory.glob("health-*.json") if re.fullmatch(r"health-[0-9]+\.json", p.name)]
        data = read(path)
        ms = int(now.timestamp() * 1000)
        age = ms - count(data["at"])
        directory_age = ms - count(data["directoryAt"])
        require(min(age, directory_age) >= 0)
        out = {key: count(data[key]) for key in ("accounts", "configured", "selected", "scopeErrors")}
        out.update(age_seconds=age // 1000, directory_seconds=directory_age // 1000)
        if max(age, directory_age) >= 300000:
            return dict(out, status="stale", issues=["heartbeat_stale"])
        checks = {
            "directory": data["ready"] is True and 0 < out["accounts"] == out["configured"]
                         and out["selected"] <= out["accounts"] and not out["scopeErrors"],
            "orders": data["orders"] is True,
            "alerts": data["alerts"] == [],
            "expiry": count(data["oceanExpiresAt"]) > ms + 3600000,
            "backup": data["backupFailed"] is False and 0 <= ms - count(data["backupAt"]) < 370 * 60000,
            "disk": count(data["diskFreeBytes"]) >= 512 * 1024**2,
            "access": count(data["devices"]) > 0 and (data["adminRequired"] is False or count(data["administrators"]) > 0),
        }
        issues = [code for code, valid in checks.items() if not valid]
        return dict(out, status="failed" if issues else "ok", issues=issues)
    except ERRORS:
        return dict(status="unknown", issues=["health_unverified"])


def inspect(root, days, now):
    db = root / "var/lib/ads-daily/reports.sqlite3"
    try:
        before = snapshot_version(db)
        batch = evidence(root / "run/ads-daily-feishu/batch.json")
        receipts = evidence(root / "var/lib/ads-daily-feishu/receipts.json")
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as conn:
            conn.execute("PRAGMA trusted_schema=OFF")
            conn.execute("PRAGMA temp_store=MEMORY")
            reports = {d.isoformat(): {b: check_day(conn, root, b, d, now, batch, receipts)
                                       for b in BUSINESSES} for d in days}
        require(snapshot_version(db) == before)
    except ERRORS:
        reports = {d.isoformat(): {b: dict(status="unknown", issues=["database_unverified"])
                                   for b in BUSINESSES} for d in days}
    ai = ai_health(root / "run/ai-ocean-orgbravo-v2", now)
    ok = ai["status"] == "ok" and all(v["status"] == "ok" for row in reports.values() for v in row.values())
    return dict(checked_at=now.isoformat(timespec="seconds"), reports=reports, orgbravo_ai=ai, ok=ok)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", type=date.fromisoformat)
    day = parser.parse_args().date
    now = datetime.now(ZONE)
    if day and day > now.date():
        parser.error("不能核验未来的业务日")
    result = inspect(Path("/"), [day] if day else [now.date() - DAY, now.date()], now)
    print(json.dumps(result, ensure_ascii=False))
    return int(not result["ok"])


if __name__ == "__main__":
    sys.exit(main())
