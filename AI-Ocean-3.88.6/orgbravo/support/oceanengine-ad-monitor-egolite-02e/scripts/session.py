#!/usr/bin/env python3
"""记录主播场次和平台快照，统计广告侧归因的付费次数与成本。"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import uuid
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import knowledge_bridge
import live_inventory
import managed_grants


FIELDS = ("cents", "orders", "impressions", "clicks")
SWITCH_COUNTERS = ("spendFen", "impressions", "clicks")
ACTION_FIELDS = ("budget", "bid", "project-switch", "material-switch")
ZERO = dict.fromkeys(FIELDS, 0)
STAMP = re.compile(r"(\d{2}-\d{2})\s+(\d{2}:\d{2})(?:\s*更新)?")
MAX_BYTES = 32 * 1024 * 1024
# Two default three-minute rounds. This is an operational freshness limit, not a profit target.
MAX_DECISION_AGE = timedelta(minutes=6)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def identifier(value, label, numeric=False):
    if not isinstance(value, str) or not value.strip() or len(value) > 180:
        raise ValueError(f"{label}须为非空字符串，最多 180 个字符")
    value = value.strip()
    if not value.isprintable() or (numeric and not re.fullmatch(r"[0-9]+", value)):
        raise ValueError(f"{label}格式无效")
    return value


def account_ids(text):
    entries = re.split(r"[\s,，、;；]+", text.strip())
    return list(dict.fromkeys(identifier(item, "完整户号", numeric=True) for item in entries if item))


def cents(value):
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or not 0 <= amount <= Decimal("90071992547409.91"):
            raise ValueError
        whole = amount * 100
        if whole != whole.to_integral_value():
            raise ValueError
        return int(whole)
    except (InvalidOperation, ValueError):
        raise ValueError("金额须为非负数，精确到分") from None


def count(value):
    if type(value) is not int or not 0 <= value <= 9007199254740991:
        raise ValueError("订单、展示或点击数须为非负整数")
    return value


def yuan(value):
    return value / 100 if value is not None else None


def ratio(numerator, denominator):
    if not denominator:
        return None
    return float((Decimal(numerator) / Decimal(denominator)).quantize(Decimal(".01"), rounding=ROUND_HALF_UP))


def total(items):
    result = ZERO.copy()
    for item in items:
        if item is None:
            return None
        for key in FIELDS:
            result[key] += item[key]
    return result


def difference(new, old):
    return {key: new[key] - old[key] for key in FIELDS}


def metrics(values):
    if values is None:
        return dict.fromkeys(("orders", "costPerOrderYuan", "spendYuan", "impressions", "clicks", "ctrPct"))
    return {
        "orders": values["orders"],
        "costPerOrderYuan": ratio(values["cents"], 100 * values["orders"]),
        "spendYuan": yuan(values["cents"]), "impressions": values["impressions"],
        "clicks": values["clicks"], "ctrPct": ratio(100 * values["clicks"], values["impressions"]),
    }


def recent(values=None, start=None, end=None):
    result = dict(metrics(values), fromUpdatedAt=start, toUpdatedAt=end, spendPerMinute=None)
    if values is not None and start and end:
        seconds = int((datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds())
        result["spendPerMinute"] = ratio(values["cents"] * 60, 100 * seconds)
    return result


def database_path():
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    return home / "oceanengine-ad-monitor-public" / "0.2e" / "sessions.sqlite3"


def open_db():
    path = database_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY, anchor TEXT NOT NULL, accounts TEXT NOT NULL, zone TEXT NOT NULL,
            first_cents INTEGER, active INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS action_scope (
            sessionId TEXT NOT NULL REFERENCES sessions(id), field TEXT NOT NULL,
            PRIMARY KEY(sessionId, field)
        );
        CREATE TABLE IF NOT EXISTS account_state (
            session_id TEXT NOT NULL REFERENCES sessions(id), account_id TEXT NOT NULL, state TEXT NOT NULL,
            PRIMARY KEY(session_id, account_id)
        );
        CREATE TABLE IF NOT EXISTS rounds (
            session_id TEXT NOT NULL REFERENCES sessions(id), round_id TEXT NOT NULL, digest TEXT NOT NULL,
            result TEXT NOT NULL, PRIMARY KEY(session_id, round_id)
        );
        CREATE INDEX IF NOT EXISTS rounds_for_session ON rounds(session_id);
        CREATE TABLE IF NOT EXISTS dashboard_config(session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS dashboard_simple_switch_scopes (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id), revision INTEGER NOT NULL,
            company TEXT NOT NULL, created_ms INTEGER NOT NULL
        );
    """)
    live_inventory.ensure_tables(db)
    return db


def profiles(anchor=None):
    """仅读取已用过的主播和户号组合，首次使用时不建立数据库。"""
    where, params = ("", ()) if anchor is None else (" WHERE anchor=?", (identifier(anchor, "主播"),))
    path = database_path()
    if not path.exists():
        return {"profiles": []}
    groups = set()
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=8)) as db:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").fetchone():
            for name, raw in db.execute("SELECT DISTINCT anchor, accounts FROM sessions" + where, params):
                accounts = json.loads(raw)
                if not isinstance(accounts, list) or not accounts:
                    raise ValueError("历史场次的户号组合无效")
                ids = tuple(sorted({identifier(value, "完整户号", numeric=True) for value in accounts}))
                groups.add((name, ids))
    return {"profiles": [{"anchor": name, "accountIds": list(ids)} for name, ids in sorted(groups)]}


def config(db, key):
    row = db.execute("SELECT anchor,accounts,zone,first_cents,active FROM sessions WHERE id=?", (key,)).fetchone()
    if row is None:
        raise ValueError("找不到指定场次")
    return dict(sessionId=key, anchor=row["anchor"], accountIds=json.loads(row["accounts"]),
                timeZone=row["zone"], firstOrderYuan=yuan(row["first_cents"]),
                active=bool(row["active"]), stopping=bool(row["active"]) and live_inventory.stopping(db, key),
                **live_inventory.budget_envelope(db, key))


def allowed_fields(db, session):
    if not session["active"]:
        return []
    return [row[0] for row in db.execute(
        "SELECT field FROM action_scope WHERE sessionId=? ORDER BY field", (session["sessionId"],))]


def start(db, args):
    key = identifier(args.session_id or str(uuid.uuid4()), "场次 ID")
    anchor = identifier(args.anchor, "主播")
    accounts = account_ids(args.accounts)
    if not accounts:
        raise ValueError("请提供至少一个完整户号")
    ZoneInfo(args.time_zone)
    first = cents(args.first_order_yuan) if args.first_order_yuan is not None else None
    params = (key, anchor, encode(accounts), args.time_zone, first)
    created = db.execute("INSERT INTO sessions(id,anchor,accounts,zone,first_cents) VALUES(?,?,?,?,?) "
                         "ON CONFLICT(id) DO NOTHING", params).rowcount == 1
    # 同一次开场重试只回读当前权限，避免恢复场中已收窄或撤回的托管。
    if created:
        db.execute("INSERT INTO delivery_lifecycle(session_id,managed) VALUES(?,?)",
                   (key, int(bool(getattr(args, "autopilot", False)))))
    if created and getattr(args, "autopilot", False):
        db.executemany("INSERT INTO action_scope(sessionId,field) VALUES(?,?)",
                       ((key, field) for field in ACTION_FIELDS))
    result = config(db, key)
    if created and getattr(args, "budget_envelope_yuan", None) is not None:
        result.update(live_inventory.set_budget_envelope(db, result, args.budget_envelope_yuan))
    if (result["anchor"] != anchor or result["accountIds"] != accounts or result["timeZone"] != args.time_zone
            or result["firstOrderYuan"] != yuan(first)):
        raise ValueError("这个场次 ID 已有其他配置，修改首单成本请使用 set-targets")
    return dict(result, allowedFields=allowed_fields(db, result))


def page_clock_issue(report):
    pages = report.get("pageUpdates")
    if not isinstance(pages, list) or not pages:
        return "缺少逐页的平台更新时间"
    tag = report.get("updated")
    if not tag or any(not isinstance(row, dict) or type(row.get("page")) is not int
                      or row["page"] != n or row.get("updated") != tag
                      for n, row in enumerate(pages, 1)):
        return "项目分页缺少一致的平台更新时间"
    if report.get("listUpdates", [tag]) != [tag]:
        return "项目列表的更新时间不一致"
    stats = report.get("stats", {})
    if not isinstance(stats, dict) or stats.get("projectPages", len(pages)) != len(pages):
        return "项目分页更新时间覆盖不完整"
    if any("projectPage" in row and (type(row["projectPage"]) is not int or not 1 <= row["projectPage"] <= len(pages))
           for row in report["projects"]):
        return "项目所在页缺少更新时间"
    return None


def timestamp(account, zone, now):
    text = account.get("capturedAt")
    if not isinstance(text, str):
        raise ValueError("缺少 capturedAt 采集时间")
    captured = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if captured.tzinfo is None:
        raise ValueError("capturedAt 须含时区")
    captured = captured.astimezone(zone)
    if captured > now:
        raise ValueError("采集时间晚于当前核验时钟")
    day = date.fromisoformat(account["day"])
    if captured.date() != day:
        raise ValueError("平台统计日与采集当地日期不同")
    # Old packets can still be displayed and replayed, even though they cannot prove page consistency.
    if "pageUpdates" in account or "listUpdates" in account:
        conflict = page_clock_issue(account)
        if conflict:
            raise ValueError(conflict)
    match = STAMP.fullmatch(str(account.get("updated") or "").strip())
    if not match or match[1] != day.strftime("%m-%d"):
        raise ValueError("缺少同一统计日的有效平台更新时间")
    source = datetime.fromisoformat(f"{day.isoformat()}T{match[2]}").replace(tzinfo=zone)
    if source.utcoffset() != source.replace(fold=1).utcoffset():
        raise ValueError("平台分钟处于夏令时切换区间，无法核对更新时间")
    if source > captured:
        raise ValueError("平台更新时间晚于采集时间")
    return source.isoformat()


def project_values(report):
    if not isinstance(report.get("projects"), list):
        raise ValueError("该户缺少完整项目列表")
    result = {}
    for row in report["projects"]:
        key = row["id"]
        if not isinstance(key, str) or not re.fullmatch(r"[0-9]{1,180}", key):
            raise ValueError("项目 ID 须为完整数字字符串")
        if key in result:
            raise ValueError("同一户的项目 ID 重复")
        result[key] = dict(cents=cents(row["spend"]), orders=count(row["pay"]),
                           impressions=count(row["impr"]), clicks=count(row["clicks"]))
    return result


def material_ids_by_project(report):
    result = {}
    for project in report["projects"]:
        materials = project.get("materials")
        if not isinstance(materials, list):
            continue
        seen, duplicates = set(), set()
        for material in materials:
            if not isinstance(material, dict):
                continue
            mid = material.get("id")
            if "id" in material and mid is None and material.get("name") == "直播间画面":
                mid = "live"
            elif not isinstance(mid, str) or not re.fullmatch(r"[0-9]{1,180}", mid):
                continue
            if mid in seen:
                duplicates.add(mid)
            seen.add(mid)
        if seen:
            result[project["id"]] = sorted(seen - duplicates)
    return result


def initial_state(day, stamp, values, continuous):
    first = {}
    for key, value in values.items():
        if value["orders"]:
            first[key] = {"status": "already_paid_at_baseline", "scope": "sinceTakeover",
                          "baselineHadRow": True, "baselineDayOrders": value["orders"],
                          "baselineDaySpendYuan": yuan(value["cents"])}
    return dict(day=day, baseAt=stamp, base=values, lastAt=stamp, last=values,
                continuous=continuous, first=first)


def update_account(state, day, stamp, values, establish):
    """返回新状态、读数状态、原因，以及本轮可验证的上一个平台点。"""
    if state is None:
        if not establish:
            return None, "waiting_baseline", "等待本场所有户齐备后建立共同基线", None
        return initial_state(day, stamp, values, True), "baseline", "首次采集仅建立接管基线", None
    if stamp < state["lastAt"]:
        return state, "out_of_order", "平台更新时间回拨，沿用上次可信基线", None
    if stamp == state["lastAt"]:
        if values != state["last"]:
            return state, "timestamp_conflict", "同一平台更新时间出现不同数值，等待下一次更新", None
        return state, "unchanged", "平台更新时间未推进", None
    if day != state["day"]:
        return initial_state(day, stamp, values, False), "discontinuity", "已跨统计日，缺少前一日收盘数据", None
    previous = state["last"]
    if any(key not in values or any(values[key][f] < old[f] for f in FIELDS) for key, old in previous.items()):
        return initial_state(day, stamp, values, False), "discontinuity", "已有项目消失或计数回拨，接管累计有缺口", None
    old_stamp = state["lastAt"]
    for key, value in values.items():
        before = previous.get(key, ZERO)
        new_orders = value["orders"] - before["orders"]
        observed = state["first"].get(key, {}).get("status")
        if not state["continuous"] or new_orders <= 0 or observed not in (None, "already_paid_at_baseline"):
            continue
        baseline = state["base"].get(key, ZERO)
        # 首次出现在筛选表中的项目，此前在该表的贡献为零，平台当时的精确原始消耗未知。
        day_before = before["cents"] if key in previous else None
        status = "observed" if key in previous else "first_seen_with_orders"
        if baseline["orders"]:
            status = "observed_after_baseline_orders"
        state["first"][key] = {
            "status": status, "scope": "sinceTakeover", "baselineHadRow": key in state["base"],
            "baselineDaySpendYuan": yuan(baseline["cents"]) if key in state["base"] else None,
            "baselineDayOrders": baseline["orders"] if key in state["base"] else None,
            "previousUpdatedAt": old_stamp, "firstSeenUpdatedAt": stamp,
            "previousObservedDaySpendYuan": yuan(day_before), "firstSeenDaySpendYuan": yuan(value["cents"]),
            "previousObservedSinceTakeoverSpendYuan": yuan(before["cents"] - baseline["cents"]),
            "firstSeenSinceTakeoverSpendYuan": yuan(value["cents"] - baseline["cents"]),
            "firstSeenDayOrders": value["orders"], "ordersReportedInInterval": new_orders,
        }
    state.update(lastAt=stamp, last=values)
    return state, "ok", "" if state["continuous"] else "接管累计有缺口，仅报告近期变化", (old_stamp, previous)


def empty_account(key):
    return dict(accountId=key, status="error", updatedAt=None, capturedAt=None, day=None,
                totals=metrics(None), dayTotals=metrics(None), recent=recent(), projects=[])


def render_account(report, values, stamp, state, status, previous):
    key = report["accountId"]
    row = empty_account(key)
    day_total = total(values.values())
    row.update(status=status, day=report.get("day"), capturedAt=report.get("capturedAt"), updatedAt=stamp,
               baselineAt=state["baseAt"] if state else None, dayTotals=metrics(day_total))
    if stamp:
        captured = datetime.fromisoformat(report["capturedAt"].replace("Z", "+00:00"))
        row["sourceLagSeconds"] = int((captured - datetime.fromisoformat(stamp)).total_seconds())
    covered = (state and state["continuous"] and status in ("ok", "unchanged") and stamp != state["baseAt"])
    for raw in report["projects"]:
        pid = raw["id"]
        current = values[pid]
        change = difference(current, state["base"].get(pid, ZERO)) if covered else None
        step = difference(current, previous[1].get(pid, ZERO)) if previous else None
        first = state["first"].get(pid) if state and state["continuous"] and status in ("baseline","ok","unchanged") else None
        row["projects"].append(dict(id=pid, name=raw.get("name", pid), switchOn=raw.get("switchOn"),
                                    dayTotals=metrics(current), totals=metrics(change),
                                    recent=recent(step, previous[0], stamp) if previous else recent(),
                                    previousRowObserved=bool(previous and pid in previous[1]), firstOrder=first))
    # A disappearing project breaks continuity in update_account. Within a
    # comparable window the total delta is the difference of the two sums.
    all_since = difference(day_total, total(state["base"].values())) if covered else None
    all_recent = difference(day_total, total(previous[1].values())) if previous else None
    row["totals"] = metrics(all_since)
    if previous:
        row["recent"] = recent(all_recent, previous[0], stamp)
    return row, (day_total, all_since, all_recent)


def round_message(session, key):
    return dict(**session, roundId=key, decisionReady=False, recentDecisionReady=False,
                coverage="本场各户齐备的首个有效快照以来；当日数据按通投项目消耗≥0.1元统计，出单按广告归因付费次数",
                totals=metrics(None), dayTotals=metrics(None), recent=recent(), accounts=[], issues=[])


def clear_decision_point(db, session_id, account_id, state):
    if state and state.pop("lastDecisionPoint", None) is not None:
        db.execute("UPDATE account_state SET state=? WHERE session_id=? AND account_id=?",
                   (encode(state), session_id, account_id))


def calculate(db, session, key, data, *, now=None):
    accounts = session["accountIds"]
    now = datetime.now(timezone.utc) if now is None else now
    if now.tzinfo is None:
        raise ValueError("核验时钟须含时区")
    zone = ZoneInfo(session["timeZone"])
    incoming, failures = {}, {}
    reported, errors = data.get("reports"), data.get("errors")
    if not isinstance(reported, list) or not isinstance(errors, list):
        raise ValueError("reports 与 errors 须为数组")
    selected = set(accounts)
    for batch, failed in ((reported, False), (errors, True)):
        for obj in batch:
            aid = obj.get("accountId") if isinstance(obj, dict) else None
            if not isinstance(aid, str) or aid not in selected:
                raise ValueError("本轮含非本场户号或无户号的数据")
            if aid in incoming or aid in failures:
                raise ValueError(f"户号 {aid} 在本轮重复")
            if failed or "error" in obj:
                failures[aid] = str(obj.get("error") or "该户读取失败")[:500]
                continue
            try:
                values = project_values(obj)
            except (TypeError, KeyError, AttributeError, ValueError) as exc:
                failures[aid] = f"项目数据无法核对：{exc}"
                continue
            try:
                stamp, issue = timestamp(obj, zone, now), ""
            except (TypeError, KeyError, ValueError, OverflowError) as exc:
                stamp, issue = None, str(exc)
            incoming[aid] = obj, values, stamp, issue
    days = {r[0].get("day") for r in incoming.values() if isinstance(r[0].get("day"), str)}
    together = len(incoming) == len(accounts) and len(days) == 1 and all(r[2] for r in incoming.values())
    output = round_message(session, key)
    aggregate = []
    for aid in accounts:
        stored = db.execute("SELECT state FROM account_state WHERE session_id=? AND account_id=?",
                            (session["sessionId"], aid)).fetchone()
        state = json.loads(stored[0]) if stored else None
        item = incoming.get(aid)
        if item is None:
            output["accounts"].append(empty_account(aid))
            output["issues"].append(f"{aid}：{failures.get(aid, '本轮缺少该户数据')}")
            aggregate.append((None, None, None))
            clear_decision_point(db, session["sessionId"], aid, state)
            continue
        report, values, stamp, issue = item
        previous = None
        previous_point = state.get("lastDecisionPoint") if state else None
        point = {"platformAt": stamp, "capturedAt": report["capturedAt"]} if stamp and not page_clock_issue(report) else None
        previous_materials = state.get("lastDecisionMaterials", {}) if state else {}
        current_materials = {}
        status = "unverified"
        if stamp:
            state, status, issue, previous = update_account(state, report["day"], stamp, values, together)
            if state and status in ("baseline", "ok", "discontinuity"):
                state["lastDecisionPoint"] = point
                if point:
                    current_materials = material_ids_by_project(report)
                state["lastDecisionMaterials"] = current_materials
                db.execute("INSERT INTO account_state VALUES(?,?,?) ON CONFLICT(session_id,account_id) "
                           "DO UPDATE SET state=excluded.state", (session["sessionId"], aid, encode(state)))
        if status in ("unverified", "out_of_order", "timestamp_conflict"):
            clear_decision_point(db, session["sessionId"], aid, state)
        row, raw = render_account(report, values, stamp, state, status, previous)
        # These timestamps come from two accepted platform points. New fields do not grant old ledger rows a clock.
        if previous and previous_point and point:
            row["decisionWindow"] = [previous_point, point]
            for project in row["projects"]:
                pid = project["id"]
                both = set(previous_materials.get(pid, ())).intersection(current_materials.get(pid, ()))
                if both:
                    project["observedMaterialIds"] = sorted(both)
        output["accounts"].append(row)
        aggregate.append(raw)
        if issue:
            output["issues"].append(f"{aid}：{issue}")
    if together and not any(row["status"] in ("out_of_order", "timestamp_conflict") for row in output["accounts"]):
        output["dayTotals"] = metrics(total(row[0] for row in aggregate))
        output["totals"] = metrics(total(row[1] for row in aggregate))
    if together and all(row[2] is not None for row in aggregate):
        starts = [r["recent"]["fromUpdatedAt"] for r in output["accounts"]]
        ends = [r["recent"]["toUpdatedAt"] for r in output["accounts"]]
        values = total(row[2] for row in aggregate)
        if len(set(starts)) == len(set(ends)) == 1:
            output["recent"] = recent(values, starts[0], ends[0])
        elif max(starts) < min(ends):
            # 错开的窗口只能估算共同的用钱速度。订单、消耗和每单成本没有相同起止时间可供合计。
            combined_rate = Decimal(0)
            for raw, start_, end in zip(aggregate, starts, ends):
                seconds = int((datetime.fromisoformat(end) - datetime.fromisoformat(start_)).total_seconds())
                combined_rate += Decimal(raw[2]["cents"]) * 60 / (100 * seconds)
            output["recent"].update(spendPerMinute=float(combined_rate.quantize(Decimal(".01"), rounding=ROUND_HALF_UP)),
                                    rateMethod="sumOfOverlappingAccountRates")
            output["issues"].append("各户近期窗口错开，仅估算各户区间流速之和；近期订单和每单成本分户报告")
        else:
            output["issues"].append("各户最近观测区间没有重叠，仅列分户流速")
    return refresh_readiness(output, now=now)


def window_issue(row, recent_from, recent_to, now, zone):
    points = row.get("decisionWindow")
    if not isinstance(points, list) or len(points) != 2:
        return "缺少两个连续且逐页更新时间一致的观测点"
    times = []
    for point, expected in zip(points, (recent_from, recent_to)):
        if not isinstance(point, dict) or point.get("platformAt") != expected:
            return "观测回传窗口与本轮统计不一致"
        try:
            platform = datetime.fromisoformat(expected)
            captured = datetime.fromisoformat(point["capturedAt"].replace("Z", "+00:00"))
        except (AttributeError, TypeError, ValueError, KeyError):
            return "缺少有效的观测时间"
        if platform.tzinfo is None or captured.tzinfo is None or captured < platform or captured > now:
            return "采集或平台时间未核实"
        if captured - platform > MAX_DECISION_AGE:
            return "采集时平台数据已超过 6 分钟时效"
        times.append((platform, captured))
    (start, first_capture), (end, last_capture) = times
    if not start < end or end - start > MAX_DECISION_AGE or first_capture > last_capture:
        return "两个观测点不构成 6 分钟内的连续区间"
    if end.astimezone(zone).date() != now.astimezone(zone).date() or now - end > MAX_DECISION_AGE:
        return "最近平台更新时间已超出本统计日或 6 分钟时效"
    return None


def refresh_readiness(result, *, now=None):
    """Re-evaluate the persisted evidence at the time it is used, including on latest/dispatch."""
    result.update(decisionReady=False, recentDecisionReady=False)
    if not result["active"] or result.get("stopping"):
        return result
    rows = result["accounts"]
    if not rows or {r["accountId"] for r in rows} != set(result["accountIds"]) or any(r["status"] != "ok" for r in rows):
        return result
    recent_totals = result["recent"]
    recent_from, recent_to = recent_totals.get("fromUpdatedAt"), recent_totals.get("toUpdatedAt")
    if not recent_from or not recent_to or recent_totals.get("orders") is None:
        return result
    now = datetime.now(timezone.utc) if now is None else now
    if now.tzinfo is None:
        raise ValueError("核验时钟须含时区")
    zone = ZoneInfo(result["timeZone"])
    for row in rows:
        issue = window_issue(row, recent_from, recent_to, now, zone)
        if issue:
            note = f"{row['accountId']}：{issue}"
            if note not in result["issues"]:
                result["issues"].append(note)
            return result
    result["recentDecisionReady"] = True
    result["decisionReady"] = result["totals"]["orders"] is not None
    return result


def dashboard_revision(db, sid):
    row = db.execute("SELECT revision FROM dashboard_config WHERE session_id=?", (sid,)).fetchone()
    return row[0] if row else None


def dashboard_window_current(db, row, now):
    at = int(now.timestamp() * 1000)
    return (row.get("dashboardEvidenceRoundId") and row["active"] and not row.get("stopping")
            and row["dashboardRevision"] == dashboard_revision(db, row["sessionId"])
            and row["dashboardCapturedMs"] <= at <= row["dashboardEvidenceUntilMs"])


def simple_switch_scope(db, sid, revision):
    return db.execute("""SELECT company,created_ms FROM dashboard_simple_switch_scopes
                      WHERE session_id=? AND revision=?""", (sid, revision)).fetchone()


def simple_switch_point(data, scope, session, now):
    proof = data["simpleSwitchObservation"]
    if (not isinstance(proof, dict) or proof.get("company") != scope["company"] or data["errors"] != []
            or not isinstance(data["reports"], list) or len(data["reports"]) != 1):
        raise ValueError("本轮缺少同户智擎项目开关采集回执")
    raw = data["reports"][0]
    if (not isinstance(raw, dict) or session["accountIds"] != [raw.get("accountId")] or "units" in raw or raw.get("error")
            or raw.get("fullData") is not True or raw.get("edition") not in (None, "智擎版", "standard", "zhiqing")
            or raw.get("advertiserId", raw["accountId"]) != raw["accountId"]
            or raw.get("company", scope["company"]) != scope["company"] or not isinstance(raw.get("projects"), list)
            or page_clock_issue(raw)):
        raise ValueError("本轮智擎项目的户号、版别、范围或逐页时钟不符")
    zone = ZoneInfo(session["timeZone"])
    stamp = timestamp(raw, zone, now)
    platform = datetime.fromisoformat(stamp)
    captured = datetime.fromisoformat(raw["capturedAt"].replace("Z", "+00:00"))
    captured_ms = int(captured.timestamp() * 1000)
    platform_ms = int(platform.timestamp() * 1000)
    if (type(proof.get("platformAt")) is not int or proof["platformAt"] != platform_ms
            or captured_ms < scope["created_ms"] or now - platform > MAX_DECISION_AGE
            or platform.astimezone(zone).date() != now.astimezone(zone).date()):
        raise ValueError("本轮智擎项目的平台或采集时间已失效")
    minimum = count(raw["spendFilterMinFen"])
    projects = {}
    for project in raw["projects"]:
        pid = project["id"]
        if (not isinstance(pid, str) or not re.fullmatch(r"[0-9]{1,64}", pid) or pid in projects
                or "pay" in project or type(project["switchOn"]) is not bool
                or project.get("accountId", raw["accountId"]) != raw["accountId"]
                or project.get("advertiserId", raw["accountId"]) != raw["accountId"]
                or project.get("company", scope["company"]) != scope["company"]
                or project.get("day", raw["day"]) != raw["day"] or "projectId" in project):
            raise ValueError("本轮项目标识、开关或证据口径不符")
        spend = cents(project["spend"])
        if spend < minimum:
            raise ValueError("本轮项目不在已核实的消耗筛选范围")
        projects[pid] = dict(switchOn=project["switchOn"], spendFen=spend,
                             impressions=count(project["impr"]), clicks=count(project["clicks"]))
    return {"day": raw["day"], "minimumSpendFen": minimum, "accountId": raw["accountId"], "platformAt": stamp,
            "capturedAt": raw["capturedAt"], "projects": projects}, captured_ms, platform


def mark_simple_switch_evidence(db, data, result, now):
    sid, revision = result["sessionId"], data.get("dashboardRevision")
    scope = simple_switch_scope(db, sid, revision) if type(revision) is int and revision > 0 else None
    if not scope or revision != dashboard_revision(db, sid) or result["stopping"]:
        raise ValueError("本场缺少对应版本的智擎项目观测授权")
    result.update(simpleSwitchObservation=True, dashboardEvidenceRoundId=None, dashboardSwitchProjects=[],
                  coverage="同户同日智擎项目的开关、消耗、展示和点击")
    try:
        point, captured_ms, platform = simple_switch_point(data, scope, result, now)
    except (AttributeError, TypeError, ValueError, KeyError, OverflowError) as error:
        result["issues"].append(str(error))
        return
    content = {key: value for key, value in point.items() if key != "capturedAt"}
    digest = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    latest = db.execute("SELECT result FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()
    previous = json.loads(latest[0]) if latest else {}
    before = previous.get("simpleSwitchPoint") if previous.get("dashboardRevision") == revision else None
    result.update(dashboardRevision=revision, dashboardCapturedMs=captured_ms, dashboardReportedDigest=digest)
    if before and captured_ms < previous["dashboardCapturedMs"]:
        return
    if before and point["platformAt"] <= before["platformAt"]:
        if digest == previous["dashboardReportedDigest"]:
            # Equal reads preserve the original window and deadline.
            result["simpleSwitchPoint"] = before
            if previous.get("dashboardEvidenceRoundId") and captured_ms <= previous["dashboardEvidenceUntilMs"]:
                for key in ("dashboardEvidenceRoundId", "dashboardEvidenceUntilMs", "dashboardSwitchProjects"):
                    result[key] = previous[key]
        return
    result["simpleSwitchPoint"] = point
    if (not before or before["day"] != point["day"] or before["minimumSpendFen"] != point["minimumSpendFen"]
            or captured_ms <= previous["dashboardCapturedMs"]):
        return
    window = [{key: read[key] for key in ("platformAt", "capturedAt")} for read in (before, point)]
    zone = ZoneInfo(result["timeZone"])
    if window_issue({"decisionWindow": window}, before["platformAt"], point["platformAt"], now, zone):
        return
    prior_projects = before["projects"]
    stable = [pid for pid, values in point["projects"].items() if pid in prior_projects
              and values["switchOn"] is prior_projects[pid]["switchOn"]
              and all(values[key] >= prior_projects[pid][key] for key in SWITCH_COUNTERS)]
    if stable:
        midnight = datetime.combine(platform.astimezone(zone).date() + timedelta(days=1), datetime.min.time(), zone)
        result.update(dashboardEvidenceRoundId=result["roundId"], dashboardSwitchProjects=stable, simpleSwitchWindow=window,
                      dashboardEvidenceUntilMs=min(int((platform + MAX_DECISION_AGE).timestamp() * 1000),
                                                   int(midnight.timestamp() * 1000) - 1))


def mark_dashboard_evidence(db, data, result, now):
    """Carry a validated project window across identical completed dashboard reads."""
    if "dashboardRevision" not in data and "browserEvidenceDigest" not in data:
        return
    result["dashboardEvidenceRoundId"] = None
    revision, edition_digest = data.get("dashboardRevision"), data.get("browserEvidenceDigest")
    sid = result["sessionId"]
    if (type(revision) is not int or revision <= 0 or revision != dashboard_revision(db, sid)
            or not isinstance(edition_digest, str) or not re.fullmatch(r"[0-9a-f]{64}", edition_digest)
            or result.get("stopping") or data["errors"] or len(data["reports"]) != 1 or len(result["accounts"]) != 1):
        return
    raw, account = data["reports"][0], result["accounts"][0]
    if (account["status"] not in ("baseline", "ok", "unchanged", "discontinuity") or not account["projects"]
            or "units" in raw or raw.get("edition") not in (None, "智擎版", "standard", "zhiqing") or page_clock_issue(raw)):
        return
    platform = datetime.fromisoformat(account["updatedAt"])
    captured = datetime.fromisoformat(account["capturedAt"].replace("Z", "+00:00"))
    zone = ZoneInfo(result["timeZone"])
    if now - platform > MAX_DECISION_AGE or platform.astimezone(zone).date() != now.astimezone(zone).date():
        return
    # The dashboard digest covers both editions. Independently compare the raw
    # Zhiqing projects, switches, materials, settings and per-page platform clocks.
    # materialTiming measures this process opening a drawer; it is not a platform value.
    content = {k: raw.get(k) for k in ("accountId", "day", "updated", "pageUpdates", "listUpdates", "funnelColumns")}
    content["projects"] = [{k: v for k, v in p.items() if k != "materialTiming"} for p in raw["projects"]]
    digest = hashlib.sha256(json.dumps([edition_digest, content], sort_keys=True, separators=(",", ":"),
                                       allow_nan=False).encode()).hexdigest()
    captured_ms = int(captured.timestamp() * 1000)
    result.update(dashboardRevision=revision, dashboardReportedDigest=digest, dashboardCapturedMs=captured_ms)
    previous = db.execute("SELECT result FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()
    previous = json.loads(previous[0]) if previous else {}
    if live_inventory.has_table(db, "dashboard_managed_scope"):
        owned = db.execute("SELECT grants FROM dashboard_managed_scope WHERE sid=? AND account_id=? AND revision=? AND revoked_through<?",
                           (sid,account["accountId"],revision,revision)).fetchone()
        if owned and owned[0] != "[]":
            points = managed_grants.raw_points(raw, json.loads(owned[0]))
            result["dashboardActionPoint"] = points
            if previous.get("dashboardRevision") == revision:
                if account["status"] == "unchanged" and previous.get("dashboardReportedDigest") == digest:
                    result["dashboardActionValues"] = previous.get("dashboardActionValues", {})
                elif result["recentDecisionReady"]:
                    before = previous.get("dashboardActionPoint", {})
                    result["dashboardActionValues"] = {k:v for k,v in points.items()
                                                       if type(before.get(k)) == type(v) and before[k] == v}
    if account["status"] != "unchanged":
        result["dashboardPlatformCapturedAt"] = account["capturedAt"]
    if previous.get("dashboardRevision") != revision or captured_ms < previous["dashboardCapturedMs"]:
        return
    if account["status"] == "unchanged" and previous.get("dashboardReportedDigest") == digest:
        result["dashboardPlatformCapturedAt"] = previous.get("dashboardPlatformCapturedAt")
        if previous.get("dashboardEvidenceRoundId") and captured_ms <= previous["dashboardEvidenceUntilMs"]:
            result["dashboardEvidenceRoundId"] = previous["dashboardEvidenceRoundId"]
            result["dashboardEvidenceUntilMs"] = previous["dashboardEvidenceUntilMs"]
    elif (result["recentDecisionReady"] and account["decisionWindow"][0]["capturedAt"] == previous.get("dashboardPlatformCapturedAt")
          and account["decisionWindow"][0]["platformAt"] == previous["accounts"][0]["updatedAt"]):
        before = {p["id"]: p.get("switchOn") for p in previous["accounts"][0]["projects"]}
        stable = [p["id"] for p in account["projects"] if p.get("previousRowObserved") and
                  type(p.get("switchOn")) is bool and before.get(p["id"]) is p["switchOn"]]
        if not stable:
            return
        # Re-read the original two-point window again at prepare and dispatch.
        midnight = datetime.combine(platform.astimezone(zone).date() + timedelta(days=1), datetime.min.time(), zone)
        result["dashboardEvidenceRoundId"] = result["roundId"]
        result["dashboardSwitchProjects"] = stable
        result["dashboardEvidenceUntilMs"] = min(int((platform + MAX_DECISION_AGE).timestamp() * 1000),
                                                  int(midnight.timestamp() * 1000) - 1)


def require_decision_evidence(db, session_id, account_id, project_id, round_id, *, now=None, basis="session",
                              material_id=None, expected_switch=None):
    """Verify the latest physical read and the original decision window in the action transaction."""
    session = config(db, session_id)
    latest = db.execute("SELECT round_id,result FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
                        (session_id,)).fetchone()
    if not latest:
        raise ValueError("托管操作须引用本场最近一轮已入账的观测")
    row = stored_round(latest["result"], session)
    now = now or datetime.now(timezone.utc)
    if "dashboardEvidenceRoundId" in row:
        if row["dashboardEvidenceRoundId"] != round_id or not dashboard_window_current(db, row, now):
            raise ValueError("本轮缺少本场当前授权下的新鲜连续观测")
    if latest["round_id"] != round_id:
        if basis != "project" or material_id or row.get("dashboardEvidenceRoundId") != round_id:
            raise ValueError("托管操作须引用本场最近一轮已入账的观测")
        origin = db.execute("SELECT result FROM rounds WHERE session_id=? AND round_id=?",
                            (session_id, round_id)).fetchone()
        if not origin:
            raise ValueError("缺少托管操作的原始观测")
        original = stored_round(origin[0], session)
        if (original.get("dashboardEvidenceRoundId") != round_id or original.get("dashboardRevision") != row["dashboardRevision"]
                or original.get("dashboardReportedDigest") != row["dashboardReportedDigest"]):
            raise ValueError("本次读取与原始观测不一致")
        row = original
    if row.get("simpleSwitchObservation"):
        point = row["simpleSwitchPoint"]
        window = row["simpleSwitchWindow"]
        project = point["projects"].get(project_id)
        if (basis != "project" or expected_switch not in ("on", "off") or material_id
                or not simple_switch_scope(db, session_id, row["dashboardRevision"]) or point["accountId"] != account_id
                or project_id not in row["dashboardSwitchProjects"] or not project
                or project["switchOn"] is not (expected_switch == "on")
                or window_issue({"decisionWindow": window}, window[0]["platformAt"], point["platformAt"], now,
                                ZoneInfo(session["timeZone"]))):
            raise ValueError("本轮仅证明原户智擎项目在连续观测中的开关原值")
        return {"id": project_id, "switchOn": project["switchOn"],
                "switchEvidenceUntilMs": row["dashboardEvidenceUntilMs"]}
    refresh_readiness(row, now=now)
    if not session["active"] or session.get("stopping") or basis not in ("session", "project"):
        raise ValueError("场次或观测口径无效")
    if basis == "session" and not row["decisionReady"]:
        raise ValueError("本轮缺少可用于托管操作的新鲜连续观测")
    if basis == "project" and (len(row["accounts"]) != len(session["accountIds"]) or
                               any(not a.get("updatedAt") for a in row["accounts"])):
        raise ValueError("仍有账户未核实，不能据单项目窗口调投")
    for account in row["accounts"]:
        if account["accountId"] == account_id:
            if basis == "project":
                interval = account["recent"]
                if account["status"] != "ok" or window_issue(account, interval.get("fromUpdatedAt"),
                        interval.get("toUpdatedAt"), now, ZoneInfo(session["timeZone"])):
                    raise ValueError("目标项目缺少新鲜连续的本户观测")
            for project in account["projects"]:
                if project["id"] == project_id:
                    if not project.get("previousRowObserved") or ("dashboardEvidenceRoundId" in row
                            and project_id not in row.get("dashboardSwitchProjects", ())):
                        raise ValueError("目标项目缺少动作比较窗口的前一条观测")
                    if material_id is not None and material_id not in project.get("observedMaterialIds", ()):
                        raise ValueError("同户同项目的两次有效观测均须包含唯一的目标素材 ID 或固定直播间画面")
                    return project
    raise ValueError("本轮没有目标户和项目的观测")


def read_input():
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("单轮输入超过 32 MiB")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("本轮输入须为 JSON 对象")
    return data


def stored_round(value, session):
    result = json.loads(value)
    result.pop("targetOrders", None)  # 早期快照保存了当时的整份开场配置。
    result.update(session)
    return result


def record(db, session, data):
    key = identifier(data.get("roundId"), "轮次 ID")
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False)
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    old = db.execute("SELECT digest,result FROM rounds WHERE session_id=? AND round_id=?",
                     (session["sessionId"], key)).fetchone()
    if old:
        if old["digest"] != digest:
            raise ValueError("该轮次 ID 已记录为不同输入")
        result = stored_round(old["result"], session)
        if result.get("dashboardEvidenceRoundId"):
            latest = db.execute("SELECT round_id FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
                                (session["sessionId"],)).fetchone()
            if latest[0] != key or not dashboard_window_current(db, result, datetime.now(timezone.utc)):
                result["dashboardEvidenceRoundId"] = None
        return {**result, "replayed": True, "decisionReady": False, "recentDecisionReady": False}
    if not session["active"]:
        raise ValueError("该场次已结束")
    now = datetime.now(timezone.utc)
    if "simpleSwitchObservation" in data:
        result = round_message(session, key)
        mark_simple_switch_evidence(db, data, result, now)
    else:
        result = calculate(db, session, key, data, now=now)
        mark_dashboard_evidence(db, data, result, now)
    db.execute("INSERT INTO rounds VALUES(?,?,?,?)", (session["sessionId"], key, digest, encode(result)))
    return result


def cli():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    known = actions.add_parser("profiles", help="只读列出历史场次已知的主播和户号组合")
    known.add_argument("--anchor")
    begin = actions.add_parser("start")
    begin.add_argument("--anchor", required=True)
    begin.add_argument("--accounts", required=True)
    begin.add_argument("--session-id")
    begin.add_argument("--time-zone", default="Asia/Taipei")
    begin.add_argument("--autopilot", action="store_true", help="按本次开场指令为新场次登记整场自动调投")
    begin.add_argument("--goal", help="本场明确经营目标；同主播及同目标用于跨场参考")
    begin.add_argument("--room-id", help="已核实的直播间标识，可省略")
    commands = {}
    for key in ("get", "set-targets", "set-budget-envelope", "record", "latest", "inventory", "readback", "settlement", "end", "sync-knowledge"):
        commands[key] = actions.add_parser(key)
        commands[key].add_argument("--session", required=True)
    begin.add_argument("--first-order-yuan")
    envelope_help = "本场跨户可调项目日预算授权上限之和，单位元"
    begin.add_argument("--budget-envelope-yuan", help=envelope_help)
    commands["set-budget-envelope"].add_argument("--budget-envelope-yuan", required=True, help=envelope_help)
    for key in ("inventory", "readback"):
        commands[key].add_argument("--account", required=True)
    commands["inventory"].add_argument("--show", action="store_true")
    commands["end"].add_argument("--outcome", choices=("readonly", "handed_off", "verified_stopped"))
    commands["end"].add_argument("--reason", help="人工接手依据")
    commands["set-targets"].add_argument("--first-order-yuan", required=True)
    args = parser.parse_args()
    if args.command == "profiles":
        return profiles(args.anchor)
    show_inventory = args.command == "inventory" and args.show
    data = read_input() if args.command in ("record", "inventory", "readback") and not show_inventory else None
    knowledge_bridge.private_files()
    with closing(open_db()) as db, db:
        db.execute("BEGIN" if args.command in ("get", "latest", "settlement") or show_inventory else "BEGIN IMMEDIATE")
        if args.command == "start":
            result = start(db, args)
            knowledge_bridge.remember_context(db, result, args.goal, args.room_id)
        else:
            result = session = config(db, args.session)
        if args.command == "get":
            return session
        if args.command == "set-budget-envelope":
            return live_inventory.set_budget_envelope(db, session, args.budget_envelope_yuan)
        if args.command == "inventory":
            if show_inventory:
                return live_inventory.view(db, session, args.account)
            return live_inventory.register(db, session, args.account, data)
        if args.command == "readback":
            return live_inventory.capture_readback(db, session, args.account, data)
        if args.command == "settlement":
            return live_inventory.settlement(db, session)
        if args.command == "record":
            result = record(db, session, data)
            if result.get("simpleSwitchObservation"):
                return result
            late = knowledge_bridge.remember_packet(db, session, data)
            if not late:
                return result
        if args.command == "latest":
            last = db.execute("SELECT result FROM rounds WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
                              (args.session,)).fetchone()
            result = stored_round(last[0], session) if last else round_message(session, None)
            return refresh_readiness(result)
        if args.command in ("end", "sync-knowledge"):
            knowledge_bridge.remember_context(db, session)
            if args.command == "end":
                delivery = live_inventory.end(db, session, args.outcome, args.reason)
                db.execute("UPDATE sessions SET active=0 WHERE id=?", (args.session,))
                result = {**config(db, args.session), "delivery": delivery}
            if not result["active"]:
                knowledge_bridge.remember_close(db,args.session,session["active"] and args.command == "end")
        if args.command == "set-targets":
            if not session["active"]:
                raise ValueError("该场次已结束，无法修改首单成本")
            db.execute("UPDATE sessions SET first_cents=? WHERE id=?", (cents(args.first_order_yuan), args.session))
            return config(db, args.session)
    # The source commit must be visible (and the ledger unlocked) before the local bridge reads it.
    result["knowledge"] = knowledge_bridge.synchronize(database_path(), result["sessionId"])
    return result


if __name__ == "__main__":
    try:
        print(encode(cli()))
    except (ValueError, KeyError, OSError, sqlite3.Error, ZoneInfoNotFoundError) as error:
        print(encode({"error": str(error)}), file=sys.stderr)
        sys.exit(1)
