"""本场的项目归属、金额范围和停投回读。调用方在同一个写事务中检查与提交。"""

import json
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation


MAX_READBACK_AGE_SECONDS = 6 * 60


def ensure_tables(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS delivery_lifecycle (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id), managed INTEGER NOT NULL,
            stopping_at TEXT, outcome TEXT, reason TEXT, result_json TEXT
        );
        CREATE TABLE IF NOT EXISTS delivery_inventory (
            session_id TEXT NOT NULL REFERENCES sessions(id), account_id TEXT NOT NULL,
            revision INTEGER NOT NULL, evidence TEXT NOT NULL, readback TEXT,
            PRIMARY KEY(session_id, account_id)
        );
        CREATE TABLE IF NOT EXISTS delivery_projects (
            session_id TEXT NOT NULL, account_id TEXT NOT NULL, project_id TEXT NOT NULL,
            limits_json TEXT NOT NULL, PRIMARY KEY(session_id,account_id,project_id),
            FOREIGN KEY(session_id,account_id) REFERENCES delivery_inventory(session_id,account_id)
        );
        CREATE INDEX IF NOT EXISTS delivery_by_project ON delivery_projects(account_id,project_id);
        CREATE TABLE IF NOT EXISTS delivery_budget_envelopes (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id),
            limit_fen INTEGER NOT NULL CHECK(limit_fen BETWEEN 0 AND 9007199254740991),
            allocated_fen INTEGER NOT NULL CHECK(allocated_fen BETWEEN 0 AND limit_fen)
        );
        CREATE TRIGGER IF NOT EXISTS delivery_budget_insert AFTER INSERT ON delivery_projects
            BEGIN
                UPDATE delivery_budget_envelopes
                SET allocated_fen=allocated_fen+COALESCE(json_extract(NEW.limits_json,'$.budget.max'),0)
                WHERE session_id=NEW.session_id;
            END;
        CREATE TRIGGER IF NOT EXISTS delivery_budget_update AFTER UPDATE OF limits_json ON delivery_projects
            WHEN NEW.limits_json<>OLD.limits_json
            BEGIN
                UPDATE delivery_budget_envelopes
                SET allocated_fen=allocated_fen-COALESCE(json_extract(OLD.limits_json,'$.budget.max'),0)
                    +COALESCE(json_extract(NEW.limits_json,'$.budget.max'),0)
                WHERE session_id=NEW.session_id;
            END;
        CREATE TRIGGER IF NOT EXISTS delivery_budget_delete AFTER DELETE ON delivery_projects
            BEGIN
                UPDATE delivery_budget_envelopes
                SET allocated_fen=allocated_fen-COALESCE(json_extract(OLD.limits_json,'$.budget.max'),0)
                WHERE session_id=OLD.session_id;
            END;
    """)


def utc_now():
    return datetime.now(timezone.utc)


def utc_text(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def note(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 1000:
        raise ValueError("请提供可回查的盘点、回读依据或交接原因（最多 1000 字）")
    return value.strip()


def amount(value):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)) or not re.fullmatch(r"[0-9]{1,14}(?:\.[0-9]{1,2})?", str(value)):
        raise ValueError("授权金额须为非负元数，最多两位小数")
    try:
        n = Decimal(str(value))
        if not n.is_finite() or n < 0 or n > Decimal("90071992547409.91") or n * 100 != (n * 100).to_integral_value():
            raise ValueError
        return int(n * 100)
    except (ValueError, InvalidOperation):
        raise ValueError("授权金额须为非负元数，最多两位小数") from None


def mark_managed(db, session_id):
    db.execute("""INSERT INTO delivery_lifecycle(session_id,managed) VALUES(?,1)
        ON CONFLICT(session_id) DO UPDATE SET managed=1""", (session_id,))


def stopping(db, session_id):
    return bool(db.execute("SELECT 1 FROM delivery_lifecycle WHERE session_id=? AND stopping_at IS NOT NULL",
                           (session_id,)).fetchone())


def begin_stop(db, session_id):
    mark_managed(db, session_id)
    db.execute("UPDATE delivery_lifecycle SET stopping_at=COALESCE(stopping_at,?) WHERE session_id=?",
               (utc_text(utc_now()), session_id))


def records(data, keys):
    rows = data.get("projects")
    if not isinstance(rows, list) or len(rows) > 5000:
        raise ValueError("projects 需要明确列出本户本场全部项目，每户最多 5000 项")
    result = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) - keys:
            raise ValueError("项目字段无效")
        pid = row.get("id")
        if not isinstance(pid, str) or not re.fullmatch(r"[0-9]{1,180}", pid) or pid in result:
            raise ValueError("完整项目 ID 须为本户唯一的数字字符串")
        result[pid] = row
    return result


def owned(db, sid, aid):
    return {r[0]: json.loads(r[1]) for r in db.execute(
        "SELECT project_id,limits_json FROM delivery_projects WHERE session_id=? AND account_id=?", (sid, aid))}


def budget_envelope(db, sid):
    row = db.execute("SELECT limit_fen,allocated_fen FROM delivery_budget_envelopes WHERE session_id=?",
                     (sid,)).fetchone()
    return {"budgetEnvelopeFen": row[0] if row else None, "allocatedBudgetMaxFen": row[1] if row else None}


def check_allocation(total, ceiling):
    if total > ceiling:
        raise ValueError("各户可调项目的日预算授权上限之和超过场次授权总额")


def set_budget_envelope(db, session, raw):
    if not session["active"]:
        raise ValueError("仅可设置活跃场次的日预算授权总额")
    sid = session["sessionId"]
    ceiling = amount(raw)
    previous = budget_envelope(db, sid)
    allocated = previous["allocatedBudgetMaxFen"]
    if allocated is None:
        # One-time enrolment of existing projects. Accumulate exact integers up to the requested cap.
        allocated = 0
        for row in db.execute("SELECT json_extract(limits_json,'$.budget.max') FROM delivery_projects WHERE session_id=?", (sid,)):
            allocated += row[0] or 0
            check_allocation(allocated, ceiling)
        db.execute("INSERT INTO delivery_budget_envelopes VALUES(?,?,?)", (sid, ceiling, allocated))
    else:
        if ceiling > previous["budgetEnvelopeFen"] and stopping(db, sid):
            raise ValueError("收场期间不能扩大场次日预算授权总额")
        check_allocation(allocated, ceiling)
        db.execute("UPDATE delivery_budget_envelopes SET limit_fen=? WHERE session_id=?", (ceiling, sid))
    return {"sessionId": sid, "budgetEnvelopeFen": ceiling, "allocatedBudgetMaxFen": allocated}


def view(db, session, aid):
    if aid not in session["accountIds"]:
        raise ValueError("请指定本场账户")
    sid = session["sessionId"]
    row = db.execute("SELECT revision,evidence FROM delivery_inventory WHERE session_id=? AND account_id=?",
                     (sid, aid)).fetchone()
    return {"accountId": aid, "revision": row[0] if row else 0, "evidence": row[1] if row else None,
            "projectLimitsFen": owned(db, sid, aid), **budget_envelope(db, sid)}


def require_project(db, session_id, account_id, project_id, field, target):
    row = db.execute("""SELECT limits_json FROM delivery_projects
        WHERE session_id=? AND account_id=? AND project_id=?""", (session_id, account_id, project_id)).fetchone()
    if row is None:
        raise ValueError("项目尚无本场归属盘点")
    if field in ("budget", "bid"):
        limits = json.loads(row[0]).get(field)
        if not limits or target == "unlimited" or not limits["min"] <= amount(target) <= limits["max"]:
            raise ValueError("目标金额不在本场该项目明确授权的金额范围内")
        if field == "budget":
            envelope = budget_envelope(db, session_id)
            if envelope["budgetEnvelopeFen"] is not None:
                if limits["max"] > envelope["allocatedBudgetMaxFen"]:
                    raise ValueError("项目预算授权与场次授权合计不一致")
                check_allocation(envelope["allocatedBudgetMaxFen"], envelope["budgetEnvelopeFen"])


def register(db, session, aid, data):
    sid = session["sessionId"]
    if not session["active"] or aid not in session["accountIds"]:
        raise ValueError("只能盘点当前场次已选账户")
    evidence = note(data.get("evidence"))
    wanted = {}
    for pid, row in records(data, {"id", "budget", "bid"}).items():
        limits = {}
        for field in ("budget", "bid"):
            if field in row:
                pair = row[field]
                if not isinstance(pair, dict) or set(pair) != {"min", "max"}:
                    raise ValueError("金额授权需要 min 和 max，单位为元")
                lo, hi = amount(pair["min"]), amount(pair["max"])
                if lo > hi:
                    raise ValueError("授权下限不能大于上限")
                limits[field] = {"min": lo, "max": hi}
        wanted[pid] = limits
    current = owned(db, sid, aid)
    prior = db.execute("SELECT revision,evidence FROM delivery_inventory WHERE session_id=? AND account_id=?",
                       (sid, aid)).fetchone()
    revision = prior[0] if prior else 0
    if not prior or current != wanted or prior[1] != evidence:
        if frozen_inventory(db,sid):
            raise ValueError("批次已冻结本户清单版本，不能在收场中修改")
        expected = data.get("expectedRevision", 0)
        if type(expected) is not int or expected != revision:
            raise ValueError(f"清单版本已变化，本户当前 revision={revision}，请核对后传 expectedRevision")
        if current.keys() - wanted.keys():
            raise ValueError("本场已登记项目必须保留直到收场或人工交接")
        if stopping(db, sid) and (any(wanted[k] != v for k, v in current.items()) or
                                  any(wanted[k] for k in wanted.keys() - current.keys())):
            raise ValueError("收场中只可补录不含金额权限的新项目")
        envelope = budget_envelope(db, sid)
        ordered = wanted.items()
        if envelope["budgetEnvelopeFen"] is not None:
            def delta(pid):
                old = current.get(pid, {}).get("budget", {}).get("max", 0)
                return wanted[pid].get("budget", {}).get("max", 0) - old
            check_allocation(envelope["allocatedBudgetMaxFen"] + sum(delta(pid) for pid in wanted),
                             envelope["budgetEnvelopeFen"])
            # Release reductions before reserving increases. SQLite checks the ceiling on every row.
            ordered = [(pid, wanted[pid]) for pid in sorted(wanted, key=lambda pid: delta(pid) > 0)]
        db.execute("""INSERT INTO delivery_inventory VALUES(?,?,?,?,NULL) ON CONFLICT(session_id,account_id)
            DO UPDATE SET revision=excluded.revision,evidence=excluded.evidence,readback=NULL""",
                   (sid, aid, revision + 1, evidence))
        for pid, limits in ordered:
            busy = db.execute("""SELECT 1 FROM delivery_projects p JOIN sessions s ON s.id=p.session_id
                WHERE p.account_id=? AND p.project_id=? AND s.active=1 AND s.id<>? LIMIT 1""",
                              (aid, pid, sid)).fetchone()
            if busy:
                raise ValueError("项目已归属另一活跃场次")
            db.execute("""INSERT INTO delivery_projects VALUES(?,?,?,?) ON CONFLICT(session_id,account_id,project_id)
                DO UPDATE SET limits_json=excluded.limits_json""", (sid, aid, pid, json.dumps(limits, sort_keys=True)))
        revision += 1
    return {"sessionId": sid, "accountId": aid, "revision": revision, "projectCount": len(wanted)}


def require_inventory_revision(db, sid, aid, revision):
    row=db.execute("SELECT revision FROM delivery_inventory WHERE session_id=? AND account_id=?",(sid,aid)).fetchone()
    if not row or type(revision) is not int or row[0]!=revision:
        raise ValueError("户级盘点清单版本已变化，须人工核对冻结范围")
    return True


def frozen_inventory(db,sid):
    if has_table(db,"dashboard_managed_scope"):
        row=db.execute("SELECT close_grant FROM dashboard_managed_scope WHERE sid=?",(sid,)).fetchone()
        if row and row[0]:
            return json.loads(row[0])
    return None


def capture_readback(db, session, aid, data):
    sid = session["sessionId"]
    if not session["active"] or aid not in session["accountIds"] or not stopping(db, sid):
        raise ValueError("停投回读需要处于收场中的已选账户")
    frozen=frozen_inventory(db,sid)
    if frozen:
        require_inventory_revision(db,sid,aid,frozen.get("inventoryRevision"))
    if data.get("accountId") != aid:
        raise ValueError("回读包中的完整户号与本次登记的账户不同")
    unlisted = data.get("unlistedProjectIds", [])
    if (not isinstance(unlisted, list) or len(unlisted) > 5000 or
            any(not isinstance(pid, str) or not re.fullmatch(r"[0-9]{1,180}", pid) for pid in unlisted) or
            len(set(unlisted)) != len(unlisted) or (unlisted and data.get("complete"))):
        raise ValueError("有项目归属待核实，不能登记为完整回读")
    prior = db.execute("SELECT revision,readback FROM delivery_inventory WHERE session_id=? AND account_id=?",
                       (sid, aid)).fetchone()
    if prior is None or type(data.get("revision")) is not int or data["revision"] != prior[0]:
        raise ValueError("停投回读须绑定本户最新清单 revision")
    rows = records(data, {"id", "switch"})
    if rows.keys() - owned(db, sid, aid).keys():
        raise ValueError("出现清单以外的项目，请先核对归属并补录")
    states = {pid: row.get("switch") for pid, row in rows.items()}
    if any(value not in ("on", "off", "unknown") for value in states.values()) or type(data.get("complete")) is not bool:
        raise ValueError("请记录各项目 on/off/unknown 和是否已完成全页核对 complete")
    try:
        at = datetime.fromisoformat(data["capturedAt"].replace("Z", "+00:00"))
        if at.tzinfo is None or at > utc_now():
            raise ValueError
    except (KeyError, AttributeError, TypeError, ValueError):
        raise ValueError("capturedAt 须为已发生的带时区平台回读时间") from None
    stamp = utc_text(at)
    start = db.execute("SELECT stopping_at FROM delivery_lifecycle WHERE session_id=?", (sid,)).fetchone()[0]
    if stamp < start:
        raise ValueError("回读时间早于本场停投请求")
    proof = {"revision": prior[0], "complete": data["complete"], "capturedAt": stamp,
             "evidence": note(data.get("evidence")), "switches": states, "unlistedProjectIds": unlisted}
    old = json.loads(prior[1]) if prior[1] else None
    if old and (stamp < old["capturedAt"] or (stamp == old["capturedAt"] and old != proof)):
        raise ValueError("回读时间回拨或同一时刻证据冲突")
    db.execute("UPDATE delivery_inventory SET readback=? WHERE session_id=? AND account_id=?",
               (json.dumps(proof, ensure_ascii=False), sid, aid))
    return settlement(db, session)


def has_table(db, name):
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def settlement(db, session):
    sid = session["sessionId"]
    state = db.execute("SELECT * FROM delivery_lifecycle WHERE session_id=?", (sid,)).fetchone()
    if state and state["result_json"]:
        return json.loads(state["result_json"])
    if not session["active"]:
        return {"outcome": "legacy_ended", "platformStopVerified": False}
    if not state:
        return {"outcome": "legacy_active", "platformStopVerified": False}
    accounts, pending = [], []
    has_actions = has_table(db, "actions")
    frozen=frozen_inventory(db,sid)
    for aid in session["accountIds"]:
        entry = db.execute("SELECT revision,readback FROM delivery_inventory WHERE session_id=? AND account_id=?",
                           (sid, aid)).fetchone()
        proof = json.loads(entry[1]) if entry and entry[1] else {}
        projects = owned(db, sid, aid)
        frozen_match = not frozen or (aid==frozen["accountId"] and entry and entry[0]==frozen.get("inventoryRevision")
                                      and set(projects)==set(frozen["projectIds"]))
        switches = proof.get("switches", {})
        missing = [pid for pid in projects if switches.get(pid) != "off"]
        recent = True
        if has_actions:
            changed = db.execute("""SELECT MAX((SELECT a.updatedAt FROM actions a
                WHERE a.accountId=p.account_id AND a.projectId=p.project_id AND a.dispatchedAt IS NOT NULL
                ORDER BY a.updatedAt DESC LIMIT 1)) FROM delivery_projects p
                WHERE p.session_id=? AND p.account_id=?""", (sid, aid)).fetchone()[0]
            recent = not changed or proof.get("capturedAt", "") > changed
            pending.extend(dict(row) for row in db.execute("""SELECT a.sessionId,a.actionKey,a.projectId,a.status,a.accountId
                FROM actions a WHERE a.accountId=? AND a.status IN ('prepared','dispatched','uncertain') AND
                (a.sessionId=? OR EXISTS(SELECT 1 FROM delivery_projects p WHERE p.session_id=?
                 AND p.account_id=a.accountId AND p.project_id=a.projectId))""", (aid, sid, sid)))
        stamp = proof.get("capturedAt")
        fresh = bool(stamp and 0 <= (utc_now() - datetime.fromisoformat(stamp)).total_seconds() <= MAX_READBACK_AGE_SECONDS)
        accounts.append({"accountId": aid, "projectCount": len(projects),
                         "completeReadback": bool(proof.get("complete")), "freshReadback": fresh,
                         "readbackAfterActions": recent, "revision": entry[0] if entry else None, "pendingProjectIds": missing,
                         "readbackAt": stamp, "evidence": proof.get("evidence"),
                         "projectSwitches": {pid: switches.get(pid, "unknown") for pid in projects},
                         "unlistedProjectIds": proof.get("unlistedProjectIds", []),
                         "verified": bool(entry and frozen_match and proof.get("complete") and fresh and recent and not missing)})
    return {"outcome": "stopping" if state["stopping_at"] else ("managed" if state["managed"] else "readonly_active"),
            "platformStopVerified": bool(state["stopping_at"] and not pending and all(a["verified"] for a in accounts)),
            "accounts": accounts, "pendingActions": pending}


def end(db, session, requested, reason):
    sid = session["sessionId"]
    result = settlement(db, session)
    if not session["active"]:
        if requested and requested != result["outcome"]:
            raise ValueError("场次已结束，不能更改收场口径")
        return result
    outcome = requested or ("readonly" if result["outcome"] == "readonly_active" else "verified_stopped")
    if outcome == "handed_off":
        result["reason"] = note(reason)
    elif outcome == "readonly" and result["outcome"] != "readonly_active":
        raise ValueError("曾经托管或旧版场次须核实停投，或明确记录人工交接")
    elif outcome == "verified_stopped" and not result["platformStopVerified"]:
        raise ValueError("尚未核实全部账户和项目停投，请用 settlement 查询待核项；人工接手请显式 handed_off")
    result.update(outcome=outcome, platformStopVerified=outcome == "verified_stopped")
    db.execute("""INSERT INTO delivery_lifecycle(session_id,managed,outcome,reason,result_json) VALUES(?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET outcome=excluded.outcome,reason=excluded.reason,result_json=excluded.result_json""",
               (sid, int(outcome != "readonly"), outcome, result.get("reason"), json.dumps(result, ensure_ascii=False)))
    return result
